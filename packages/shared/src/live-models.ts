// Curated "best for Live voice" model shortlist, per provider. Live mode wants
// FAST time-to-first-token + short spoken replies. This is a hand-picked
// convenience layer over each provider's full model list (still fetched live) —
// NOT an allowlist and NOT a gate. `vision` is a hint for the picker badge only;
// frames are attached regardless and the model/provider decides what it can do.
export interface LiveModelRec {
  model: string;       // provider model id (what gets stored as `liveModel`)
  label: string;       // short human label for the chip
  note: string;        // why it's good for live
  vision: boolean;     // hint for the picker badge (does it take image input?)
  default?: boolean;   // the ✦ pick for this provider
}

export const LIVE_MODEL_RECS: Record<string, LiveModelRec[]> = {
  anthropic: [
    { model: "claude-haiku-5-5", label: "Haiku 5.5", note: "fastest Claude, vision, natural short replies", vision: true, default: true },
  ],
  openai: [
    { model: "gpt-5-mini", label: "GPT-5 mini", note: "fast, multimodal, cheap", vision: true, default: true },
    { model: "gpt-5-nano", label: "GPT-5 nano", note: "lowest latency", vision: true },
  ],
  minimax: [
    { model: "MiniMax-M2.5-highspeed", label: "M2.5 highspeed", note: "fast, strong tool use", vision: true, default: true },
    { model: "MiniMax-M3", label: "M3", note: "1M context, multimodal", vision: true },
  ],
  "opencode-go": [
    { model: "iceman-contributor-free", label: "OpenCode Cleopatra Free", note: "free and unlimited on Go, text only", vision: false, default: true },
  ],
  nvidia: [
    { model: "nvidia/nemotron-3.5-lightning-30b-a3b", label: "nvidia/nemotron-3.5-lightning-30b-a3b", note: "30B MoE (3B active), reasoning model: better answers, still fast", vision: false, default: true },
    { model: "nvidia/nemotron-3.5-super-vl-120b-a12b", label: "nvidia/nemotron-3.5-super-vl-120b-a12b", note: "120B MoE, sees images, heavier on credits", vision: true },
    { model: "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning", label: "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning", note: "30B MoE, reasoning-lean", vision: false },
  ],
  "opencode-zen": [
    { model: "iceman-free", label: "OpenCode Cleopatra Free", note: "Zen's free stealth model, text only", vision: false, default: true },
    { model: "deepseek-v4.1-flash-free", label: "DeepSeek V4.1 Flash Free", note: "free on Zen, fast", vision: false },
  ],
  radius: [
    { model: "tycho-1.0", label: "Tycho 1.0", note: "the cheapest Radius row, quick replies", vision: false, default: true },
    { model: "hal-2.0", label: "Hal 2.0", note: "the newest Hal, stronger answers", vision: false },
  ],
  // Mercury Voice is enterprise-gated: it is absent from the account's
  // /v1/models and Inception's API rejects the guessed "mercury-voice" id.
  // Do not offer a model the key cannot call. Add it only once Inception
  // enables it and publishes the real model id.
  inception: [
    { model: "mercury-3", label: "Mercury 3", note: "1M context, 50% off at launch — the cheapest Mercury chat row", vision: false, default: true },
    { model: "mercury-2.5", label: "Mercury 2.5", note: "previous-gen reasoning, fast chat", vision: false },
    { model: "mercury-2", label: "Mercury 2", note: "earlier reasoning model", vision: false },
  ],
  nous: [
    { model: "upstage/solar-mini-4-5:free", label: "Solar Mini 4.5 Free", note: "Nous Portal free tier — Hermes' own default model", vision: false, default: true },
  ],
  pups: [
    { model: "pack-of-pups", label: "Pack of Pups", note: "local 35B ternary MoE, thinking + tools, text only", vision: false, default: true },
    { model: "pack-of-pups-uncensored", label: "Pack of Pups Uncensored", note: "the uncensored local 35B ternary MoE, text only", vision: false },
  ],
};

/** Recommended live models for a provider (empty if none curated). */
export function liveRecsFor(providerId: string): LiveModelRec[] {
  return LIVE_MODEL_RECS[providerId] ?? [];
}

/** The only OpenCode models this app may spend on: the ones that cost nothing.
 *  Go's four free contributor rows are unlimited; Zen's free rows are its own
 *  list. Anything else is refused before a request is made, so a topped-up
 *  balance or a generous allowance can never be spent by accident. */
export const FREE_MODELS: Record<string, readonly string[]> = {
  "opencode-go": ["iceman-contributor-free", "beam-contributor", "muse-ember-1.1-free", "subq-savant-1.4-free"],
  "opencode-zen": [
    "iceman-free", "big-pickle", "tidepool-alpha-free", "flint-v1.1-free", "hy4-flash-free",
    "mimo-v2.6-flash-free", "nemotron-3.5-lightning-free", "nemotron-3.5-super-vl-free",
    "muse-ember-1.1-free", "subq-savant-1.4-free", "deepseek-v4.1-flash-free", "jev-1.13-free",
  ],
};

/** The name our app shows for a model where the vendor's own name is not the
 *  one we use: OpenCode's stealth models are "OpenCode Cleopatra Free" to the
 *  people who talk to them. Everything else keeps the provider's name — NVIDIA's
 *  models stay the factory ids, because "Jensen's Girlfriend" is the call line's
 *  character name (what the website serves), not the model. */
export const MODEL_LABELS: Record<string, string> = {
  "iceman-contributor-free": "OpenCode Cleopatra Free",
  "iceman-free": "OpenCode Cleopatra Free",
  "beam-contributor": "OpenCode Beam Free",
  "muse-ember-1.1-free": "OpenCode Muse Free",
  "subq-savant-1.4-free": "OpenCode Savant Free",
  "deepseek-v4.1-flash-free": "OpenCode DeepSeek Free",
};

/** Providers whose free rows are named by a suffix, so the rule cannot drift
 *  when the catalog changes: OpenRouter marks every free model `:free`. */
export const FREE_SUFFIX: Record<string, string> = { openrouter: ":free" };

/** The free model list for a provider, or null when it has no free-only rule. */
export function freeModelsFor(providerId: string): readonly string[] | null {
  if (FREE_SUFFIX[providerId]) return null; // a rule, not a list
  return FREE_MODELS[providerId] ?? null;
}

/** Whether a model may be used here: true for every provider without a free
 *  rule, and for a free model on one that has it. */
export function isFreeModel(providerId: string, model: string): boolean {
  const suffix = FREE_SUFFIX[providerId];
  if (suffix) return model.endsWith(suffix);
  const list = FREE_MODELS[providerId];
  return !list || list.includes(model);
}

/** Ollama and Hugging Face name a pulled model by where it came from
 *  ("hf.co/netprojects/Nemotron-Labs-...-GGUF:Q4_K_M"). The hosting prefix is
 *  noise in a picker; the model's own name stays. The id sent to the server is
 *  never touched - this is the label only. */
const HOSTING_PREFIX = /^(?:https?:\/\/)?(?:hf\.co|huggingface\.co)\/[^/]+\//i;

/** The name to show for a model id, in our words when we have one. */
export function modelLabel(model: string, fallback: string): string {
  return MODEL_LABELS[model] ?? fallback.replace(HOSTING_PREFIX, "");
}

/** Best-effort hint of whether a model takes image input — used only for the
 *  picker's vision badge. NOT a gate: frames are attached regardless and the
 *  provider surfaces a real error if it genuinely can't take them (never faked).
 *  Optimistic by default so we don't wrongly bias against capable models. */
export function modelVision(providerId: string, model: string): boolean {
  const rec = LIVE_MODEL_RECS[providerId]?.find((r) => r.model === model);
  if (rec) return rec.vision;
  // Known text/embedding-only families → no image badge; everything else assumed
  // multimodal (most current chat models are).
  if (/embed|whisper|tts|moderation|^text-|o1-mini|o3-mini/i.test(model)) return false;
  return true;
}
