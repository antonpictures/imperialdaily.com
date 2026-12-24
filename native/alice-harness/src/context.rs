//! Context-window budget policy — the deterministic half of compaction.
//!
//! Ported in spirit from opencode-go (`internal/llm/agent/agent.go`):
//! track prompt+completion tokens per session, compare against the model's
//! context window, and when the conversation approaches the limit, replace
//! the old history with a summary (`Summarize`, `session.SummaryMessageID`).
//! opencode triggers at 95% of the window; a small local model loses the
//! thread much earlier, so Alice compacts at 85% (soft) and hard-cuts at 95%.
//!
//! This module owns only the policy: window lookup, usage fraction, and the
//! cut-index advice. The summarization call itself stays in TypeScript,
//! which owns the provider clients. Every function is pure and tested.

use serde::{Deserialize, Serialize};

/// Fraction of the window at which a turn should compact before its next
/// request (opencode: 0.95; Alice: 0.85 — local 4B models derail sooner).
pub const SOFT_COMPACT_FRACTION: f64 = 0.85;
/// Fraction at which compaction is mandatory even mid-turn.
pub const HARD_COMPACT_FRACTION: f64 = 0.95;

/// Window assumed when nothing better is known. Local servers (Ollama)
/// report no context length and load 4096 by default unless the Modelfile
/// sets `num_ctx`, so the honest floor for an unknown LOCAL model is small;
/// an unknown remote model gets the conservative 32k.
pub const UNKNOWN_LOCAL_WINDOW: u64 = 8_192;
pub const UNKNOWN_REMOTE_WINDOW: u64 = 32_768;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContextRequest {
    pub model: String,
    /// Tokens the last request actually used (prompt + completion), when the
    /// provider reported them. 0/absent = estimate from `messages`.
    #[serde(default)]
    pub used_tokens: u64,
    /// Provider-reported window when known (models.dev / live endpoint).
    /// Wins over the static table.
    #[serde(default)]
    pub window_hint: Option<u64>,
    /// Local/keyless provider (Ollama, llama.cpp): the fallback window is
    /// the small one, because the server may only be loading that much.
    #[serde(default)]
    pub local: bool,
    /// Window the local server actually loaded this model with (/api/ps
    /// context_length), when known. Top runtime precedence: the static
    /// table's native maximum is what makes Ollama truncate from the front.
    #[serde(default)]
    pub loaded_context: Option<u64>,
    /// Raw `/api/show` parameters block from Ollama, parsed here for its
    /// `num_ctx` line — the Modelfile window the next load will use.
    #[serde(default)]
    pub show_parameters: Option<String>,
    /// Optional message texts to estimate usage from, when `used_tokens`
    /// is unknown: `[{"role":"user","text":"…"}]` shaped loosely.
    #[serde(default)]
    pub messages: Vec<ContextMessage>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContextMessage {
    #[serde(default)]
    pub role: String,
    #[serde(default)]
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContextVerdict {
    pub model: String,
    pub window: u64,
    pub used_tokens: u64,
    pub fraction: f64,
    pub should_compact: bool,
    pub hard: bool,
    pub via: String,
}

/// The static model table: conservative, well-known windows by family.
/// Checked as substrings of the lowercased model id, most specific first.
/// Only families we are confident about — an unknown model falls through
/// to the unknown-window defaults, never a guessed large window.
fn static_window(model_lower: &str) -> Option<u64> {
    const TABLE: &[(&str, u64)] = &[
        ("claude", 200_000),
        ("gemini-2.5", 1_048_576),
        ("gemini-2.0", 1_048_576),
        ("gemini-1.5", 2_097_152),
        ("gemini", 1_048_576),
        // Mercury 3 is advertised with a 1M context; the unknown-remote
        // default of 32k was dropping half of long live calls every turn.
        ("mercury-3", 1_048_576),
        ("gpt-5", 400_000),
        ("gpt-4.1", 1_047_576),
        ("gpt-4o", 128_000),
        ("gpt-4-turbo", 128_000),
        ("o1", 200_000),
        ("o3", 200_000),
        ("o4", 200_000),
        ("deepseek", 128_000),
        ("qwen", 131_072),
        ("command-r", 128_000),
        ("mistral-large", 128_000),
        ("llama-4", 1_048_576),
        ("llama-3", 131_072),
        ("llama3", 8_192),
        ("llama2", 4_096),
        ("mixtral", 32_768),
        ("phi-3", 131_072),
        ("phi", 131_072),
        ("gemma", 131_072),
        ("nemotron", 131_072),
    ];
    TABLE
        .iter()
        .find(|(needle, _)| model_lower.contains(needle))
        .map(|(_, w)| *w)
}

/// The `num_ctx` line of an Ollama `/api/show` parameters block:
/// "num_ctx                8192" → Some(8192). Below 1024 is treated as
/// absent, matching every other window source in this module.
pub fn parse_num_ctx(parameters: &str) -> Option<u64> {
    for line in parameters.lines() {
        let mut parts = line.split_whitespace();
        if parts.next() == Some("num_ctx") {
            if let Some(n) = parts.next().and_then(|v| v.parse::<u64>().ok()) {
                if n >= 1024 {
                    return Some(n);
                }
            }
        }
    }
    None
}

/// Resolve the effective context window for a model.
/// Precedence: explicit env override (set by the caller in `window_hint`
/// computation is NOT done here — see `verdict_for`) > provider hint >
/// static family table > unknown default (small for local, larger remote).
pub fn window_for(model: &str, window_hint: Option<u64>, local: bool) -> (u64, &'static str) {
    window_for_ex(model, None, None, window_hint, local)
}

/// Full precedence for a local server's model: env > the context it actually
/// loaded (`loaded_context`) > its Modelfile `num_ctx` (`show_parameters`) >
/// provider hint > static family table > unknown default. The loaded/show
/// rungs exist because the static table's native maximum (131k, 1M) is NOT
/// what Ollama loaded (8192 by default): budgeting against the table makes
/// the server silently drop the front of the prompt — system rules first.
pub fn window_for_ex(
    model: &str,
    loaded_context: Option<u64>,
    show_parameters: Option<&str>,
    window_hint: Option<u64>,
    local: bool,
) -> (u64, &'static str) {
    if let Ok(raw) = std::env::var("ALICE_CONTEXT_WINDOW") {
        if let Ok(n) = raw.trim().parse::<u64>() {
            if n >= 1024 {
                return (n, "env ALICE_CONTEXT_WINDOW");
            }
        }
    }
    if let Some(w) = loaded_context {
        if w >= 1024 {
            return (w, "ollama loaded context");
        }
    }
    if let Some(w) = show_parameters.and_then(parse_num_ctx) {
        return (w, "ollama num_ctx");
    }
    if let Some(w) = window_hint {
        if w >= 1024 {
            return (w, "provider hint");
        }
    }
    let lower = model.to_lowercase();
    if let Some(w) = static_window(&lower) {
        return (w, "static table");
    }
    if local {
        (UNKNOWN_LOCAL_WINDOW, "unknown local default")
    } else {
        (UNKNOWN_REMOTE_WINDOW, "unknown remote default")
    }
}

/// Estimate tokens for a pile of message texts (~4 chars/token, the same
/// rough ruler `token_est` uses everywhere else in this crate).
pub fn estimate_tokens(messages: &[ContextMessage]) -> u64 {
    let chars: usize = messages.iter().map(|m| m.text.chars().count()).sum();
    chars.div_ceil(4) as u64
}

/// The compaction verdict for one request: used vs window, soft/hard split.
pub fn verdict_for(req: &ContextRequest) -> ContextVerdict {
    let (window, via) = window_for_ex(
        &req.model,
        req.loaded_context,
        req.show_parameters.as_deref(),
        req.window_hint,
        req.local,
    );
    let used = if req.used_tokens > 0 {
        req.used_tokens
    } else {
        estimate_tokens(&req.messages)
    };
    let fraction = if window == 0 {
        0.0
    } else {
        used as f64 / window as f64
    };
    ContextVerdict {
        model: req.model.clone(),
        window,
        used_tokens: used,
        fraction,
        should_compact: fraction >= SOFT_COMPACT_FRACTION,
        hard: fraction >= HARD_COMPACT_FRACTION,
        via: via.to_string(),
    }
}

/// Where to cut a history of `roles` so everything before the cut can be
/// replaced by one summary note. The cut lands on a USER boundary (never
/// between an assistant tool_use and its tool_result — providers 400 on an
/// orphaned pair), keeps at least `keep_tail` messages, and never cuts the
/// pinned first message (index 0, the system prompt). Returns the cut
/// index, or `len` when nothing should be cut yet.
pub fn cut_index(roles: &[String], keep_tail: usize) -> usize {
    let len = roles.len();
    if len <= keep_tail + 1 {
        return len;
    }
    let mut cut = len.saturating_sub(keep_tail);
    while cut < len && roles[cut] != "user" {
        cut += 1;
    }
    if cut <= 1 {
        len
    } else {
        cut
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn req(model: &str, used: u64) -> ContextRequest {
        ContextRequest {
            model: model.into(),
            used_tokens: used,
            window_hint: None,
            local: false,
            loaded_context: None,
            show_parameters: None,
            messages: vec![],
        }
    }

    // window_for reads ALICE_CONTEXT_WINDOW from the process env, so every
    // test that calls it holds this lock while the env-override test flips it.
    fn env_lock() -> std::sync::MutexGuard<'static, ()> {
        static LOCK: std::sync::OnceLock<std::sync::Mutex<()>> = std::sync::OnceLock::new();
        LOCK.get_or_init(|| std::sync::Mutex::new(()))
            .lock()
            .unwrap_or_else(|e| e.into_inner())
    }

    #[test]
    fn known_families_resolve() {
        let _g = env_lock();
        std::env::remove_var("ALICE_CONTEXT_WINDOW");
        assert_eq!(window_for("claude-sonnet-4", None, false).0, 200_000);
        assert_eq!(window_for("gpt-4o-mini", None, false).0, 128_000);
        assert_eq!(window_for("gemini-2.5-pro", None, false).0, 1_048_576);
        assert_eq!(window_for("mercury-3", None, false).0, 1_048_576);
        assert_eq!(window_for("llama3.2:3b", None, true).0, 8_192);
    }

    #[test]
    fn unknowns_are_conservative() {
        let _g = env_lock();
        std::env::remove_var("ALICE_CONTEXT_WINDOW");
        assert_eq!(window_for("nemotron-3.5-bolt:e4b", None, true).1, "static table");
        assert_eq!(window_for("some-local-thing", None, true).0, UNKNOWN_LOCAL_WINDOW);
        assert_eq!(window_for("some-remote-thing", None, false).0, UNKNOWN_REMOTE_WINDOW);
    }

    #[test]
    fn provider_hint_beats_table() {
        let _g = env_lock();
        std::env::remove_var("ALICE_CONTEXT_WINDOW");
        assert_eq!(window_for("gpt-4o", Some(999_000), false).0, 999_000);
        // A nonsense hint is ignored, not trusted.
        assert_eq!(window_for("gpt-4o", Some(12), false).0, 128_000);
    }

    #[test]
    fn loaded_and_show_num_ctx_beat_the_static_table() {
        let _g = env_lock();
        std::env::remove_var("ALICE_CONTEXT_WINDOW");
        // Qwen4's static row is 131072; what Ollama loaded is 8192.
        let (w, via) = window_for_ex("Qwen4-35B-A3B-GGUF:UD-IQ3_XXS", Some(8192), None, None, true);
        assert_eq!((w, via), (8192, "ollama loaded context"));
        let (w, via) = window_for_ex(
            "Qwen4-35B-A3B-GGUF:UD-IQ3_XXS",
            None,
            Some("num_ctx                16384\ntemperature           0.6"),
            None,
            true,
        );
        assert_eq!((w, via), (16384, "ollama num_ctx"));
        // Loaded beats show; show beats hint and table.
        let (w, _) = window_for_ex("qwen3.5-32k:latest", Some(32768), Some("num_ctx 8192"), Some(999_000), true);
        assert_eq!(w, 32768);
        assert_eq!(parse_num_ctx("temperature 0.6\nnum_ctx 4096"), Some(4096));
        assert_eq!(parse_num_ctx("num_ctx 12"), None);
        assert_eq!(parse_num_ctx(""), None);
    }

    #[test]
    fn env_override_wins() {
        let _g = env_lock();
        std::env::set_var("ALICE_CONTEXT_WINDOW", "4000");
        let (w, via) = window_for("claude-sonnet-4", Some(200_000), false);
        std::env::remove_var("ALICE_CONTEXT_WINDOW");
        assert_eq!((w, via), (4000, "env ALICE_CONTEXT_WINDOW"));
    }

    #[test]
    fn soft_and_hard_thresholds() {
        let _g = env_lock();
        std::env::remove_var("ALICE_CONTEXT_WINDOW");
        let soft = verdict_for(&req("gpt-4o", 108_800)); // exactly 85%
        assert!(soft.should_compact && !soft.hard);
        let hard = verdict_for(&req("gpt-4o", 121_600)); // exactly 95%
        assert!(hard.should_compact && hard.hard);
        let calm = verdict_for(&req("gpt-4o", 100_000));
        assert!(!calm.should_compact && !calm.hard);
    }

    #[test]
    fn estimate_from_messages_when_usage_unknown() {
        let mut r = req("gpt-4o", 0);
        r.messages = vec![ContextMessage { role: "user".into(), text: "a".repeat(400) }];
        let v = verdict_for(&r);
        assert_eq!(v.used_tokens, 100);
    }

    #[test]
    fn cut_lands_on_user_boundary() {
        let roles: Vec<String> = ["system", "user", "assistant", "tool", "user", "assistant", "tool", "user"]
            .iter().map(|s| s.to_string()).collect();
        // keep_tail 3 from the end would land on "tool" (idx 6) -> advance to user at 7.
        assert_eq!(cut_index(&roles, 3), 7);
        // Nothing to cut when the history is short.
        assert_eq!(cut_index(&roles[..3], 30), 3);
        // Never cut the pinned system message.
        let roles2: Vec<String> = ["system", "assistant", "assistant", "assistant"].iter().map(|s| s.to_string()).collect();
        assert_eq!(cut_index(&roles2, 2), 4);
    }
}
