/** The only OpenCode models this app may spend on: the ones that cost nothing.
 *  Go's four free contributor rows are unlimited; Zen's free rows are its own
 *  list. Anything else is refused before a request is made, so a topped-up
 *  balance or a generous allowance can never be spent by accident. */
export const FREE_MODELS: Record<string, readonly string[]> = {
  // deepseek-v4.1-flash (DeepSeek V4.1 Flash 1214) is a paid Go row the owner
  // explicitly authorized for Nelson; every other paid row stays refused.
  "opencode-go": ["deepseek-v4.1-flash", "hy4-flash", "beam-contributor", "iceman-contributor-free"],
  "opencode-zen": [
    "iceman-free", "big-pickle", "tidepool-alpha-free", "flint-v1.1-free", "hy4-flash-free",
    "mimo-v2.6-flash-free", "nemotron-3.5-lightning-free", "nemotron-3.5-super-vl-free",
    "muse-ember-1.1-free", "subq-savant-1.4-free", "deepseek-v4.1-flash-free", "jev-1.13-free",
  ],
};

/** The name our app shows for a model. Vendor names come from the provider
 *  itself (or models.dev); we never keep a frozen rename table. Only the
 *  noise of a Hugging Face hosting prefix is stripped from local labels. */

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

/** The name to show for a model id: the provider's name, minus any hosting prefix. */
export function modelLabel(_model: string, fallback: string): string {
  return fallback.replace(HOSTING_PREFIX, "");
}

/** Best-effort hint of whether a model takes image input — used only for the
 *  picker's vision badge. NOT a gate: frames are attached regardless and the
 *  provider surfaces a real error if it genuinely can't take them (never faked).
 *  Optimistic by default so we don't wrongly bias against capable models. */
export function modelVision(_providerId: string, model: string): boolean {

  // Known text/embedding-only families → no image badge; everything else assumed
  // multimodal (most current chat models are).
  if (/embed|whisper|tts|moderation|^text-|o1-mini|o3-mini/i.test(model)) return false;
  return true;
}
