//! napi surface for `alice-say`: speech-act classification, reaction lines,
//! and the streaming ReplyGuard. Every export mirrors the TypeScript
//! original in `services/agent/src/live/`; the TS wrappers fall back to the
//! TypeScript implementations when this addon is missing.

pub mod guard;
pub mod reaction;
pub mod regexes;
pub mod speech_act;

use napi_derive::napi;

#[napi(object)]
pub struct GuardOpts {
    pub openers: Vec<String>,
    pub user_text: String,
    pub recent_sentences: Option<Vec<String>>,
    pub recent_texts: Option<Vec<String>>,
    pub repair: Option<bool>,
    pub max_sentences: Option<u32>,
    pub live_sources: Option<Vec<String>>,
    pub scene: Option<bool>,
    pub owner_name: Option<String>,
    pub owner_name_recently: Option<bool>,
    pub speaker_name: Option<String>,
}

impl From<GuardOpts> for guard::GuardOpts {
    fn from(o: GuardOpts) -> Self {
        guard::GuardOpts {
            openers: o.openers,
            user_text: o.user_text,
            recent_sentences: o.recent_sentences.unwrap_or_default(),
            recent_texts: o.recent_texts,
            repair: o.repair.unwrap_or(false),
            max_sentences: o.max_sentences.map(|n| n as usize),
            live_sources: o.live_sources,
            scene: o.scene.unwrap_or(false),
            owner_name: o.owner_name,
            owner_name_recently: o.owner_name_recently.unwrap_or(false),
            speaker_name: o.speaker_name,
        }
    }
}

#[napi]
pub struct ReplyGuard {
    inner: guard::ReplyGuard,
}

#[napi]
impl ReplyGuard {
    #[napi(constructor)]
    pub fn new(opts: GuardOpts) -> Self {
        Self { inner: guard::ReplyGuard::new(opts.into()) }
    }

    #[napi]
    pub fn push(&mut self, chunk: String) -> String {
        self.inner.push(&chunk)
    }

    #[napi]
    pub fn end_step(&mut self) -> String {
        self.inner.end_step()
    }

    /// Records the opener and returns the (capped) openers list for the caller.
    #[napi]
    pub fn end_turn(&mut self) -> Vec<String> {
        self.inner.end_turn()
    }

    #[napi]
    pub fn drain_moods(&mut self) -> Vec<String> {
        self.inner.drain_moods()
    }

    #[napi(getter)]
    pub fn said(&self) -> String {
        self.inner.said()
    }
}

// ── speech_act ──────────────────────────────────────────────────────────────

#[napi]
pub fn classify_speech_act(text: String, _prev_assistant_text: Option<String>) -> String {
    speech_act::classify_speech_act(&text).to_string()
}

#[napi]
pub fn is_view_correction(text: String) -> bool {
    speech_act::is_view_correction(&text)
}

#[napi]
pub fn rhythm_cue(text: String) -> bool {
    speech_act::rhythm_cue(&text)
}

// ── reaction ────────────────────────────────────────────────────────────────

#[napi]
pub fn reaction_key(text: String) -> String {
    reaction::reaction_key(&text)
}

#[napi]
pub fn is_reaction(text: String) -> bool {
    reaction::is_reaction(&text)
}

#[napi]
pub fn is_near_reaction(text: String) -> bool {
    reaction::is_near_reaction(&text)
}

#[napi]
pub fn next_reaction_line(chat_id: Option<String>, last: String) -> String {
    reaction::next_reaction_line(chat_id.as_deref(), &last).to_string()
}

// ── replyGuards (stateless helpers) ─────────────────────────────────────────

#[napi]
pub fn opener_key(s: String) -> String {
    guard::opener_key(&s)
}

#[napi]
pub fn asks_for_detail(text: String) -> bool {
    guard::asks_for_detail(&text)
}

#[napi]
pub fn asks_for_time(text: String) -> bool {
    guard::asks_for_time(&text)
}

#[napi]
pub fn collapse_repeat(s: String) -> String {
    guard::collapse_repeat(&s)
}

#[napi]
pub fn is_meta_sentence(sentence: String) -> bool {
    guard::is_meta_sentence(&sentence)
}

#[napi]
pub fn is_identity_disclaimer(sentence: String) -> bool {
    guard::is_identity_disclaimer(&sentence)
}

#[napi]
pub fn claims_unbacked_action(said: String) -> bool {
    guard::claims_unbacked_action(&said)
}

#[napi]
pub fn looks_like_request(user_text: String) -> bool {
    guard::looks_like_request(&user_text)
}

#[napi]
pub fn retry_note_for(user_text: String) -> String {
    guard::retry_note_for(&user_text)
}

#[napi]
pub fn unseen_claim(sentence: String, live_sources: Vec<String>) -> bool {
    guard::unseen_claim(&sentence, &live_sources)
}

#[napi]
pub fn owner_in_third_person(sentence: String) -> bool {
    guard::owner_in_third_person(&sentence)
}

#[napi]
pub fn to_second_person(sentence: String, owner_name: Option<String>) -> String {
    guard::to_second_person(&sentence, owner_name.as_deref())
}

#[napi]
pub fn same_sentence(a: String, b: String) -> bool {
    guard::same_sentence(&a, &b)
}

#[napi]
pub fn is_fabricated_quote(sentence: String, recent_texts: Vec<String>, user_text: Option<String>) -> bool {
    guard::is_fabricated_quote(&sentence, &recent_texts, user_text.as_deref().unwrap_or(""))
}

#[napi]
pub fn reacts_to(text: String, repair: Option<bool>) -> bool {
    guard::reacts_to(&text, repair.unwrap_or(false))
}

#[napi]
pub fn is_narrator_sentence(sentence: String) -> bool {
    guard::is_narrator_sentence(&sentence)
}

#[napi]
pub fn is_purple_sentence(sentence: String) -> bool {
    guard::is_purple_sentence(&sentence)
}

#[napi]
pub fn is_filler_sentence(sentence: String) -> bool {
    guard::is_filler_sentence(&sentence)
}

#[napi]
pub fn is_filler_only(text: String) -> bool {
    guard::is_filler_only(&text)
}

#[napi]
pub fn needs_filler_retry(
    said: String,
    guard_saw: bool,
    step_leak: bool,
    proactive: bool,
    has_tool_calls: bool,
    already_retried: bool,
) -> bool {
    guard::needs_filler_retry(&said, guard_saw, step_leak, proactive, has_tool_calls, already_retried)
}

#[napi]
pub fn apply_phrase_rewrites(s: String) -> String {
    guard::apply_phrase_rewrites(&s)
}

#[napi]
pub fn strip_template_tokens(s: String) -> String {
    guard::strip_template_tokens(&s)
}

#[napi]
pub fn looks_like_reasoning(text: String) -> bool {
    guard::looks_like_reasoning(&text)
}

#[napi]
pub fn strip_reasoning(text: String) -> String {
    guard::strip_reasoning(&text)
}

#[napi]
pub fn echo_gate(utterance: String, recent_spoken: String, now_ms: i64, own_audio_ended_at: i64) -> bool {
    guard::echo_gate(
        &utterance,
        &recent_spoken,
        now_ms.max(0) as u64,
        own_audio_ended_at.max(0) as u64,
    )
}
