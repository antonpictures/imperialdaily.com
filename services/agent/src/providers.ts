import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  listProviders, createProvider, updateProvider,
  getProviderApiKey, getSetting, getAllSettings,
} from "@companion/db";
import {
  BUILTIN_PROVIDERS, envKeyFor, fetchModels, isReasoningModel, resolveApiMode, withSettings,
  type ChatRequest, type ProviderInfo, type Effort,
} from "@companion/harness";
import { isFreeModel, lineById, type CallLine } from "@companion/shared";
import { effectiveCallLines } from "./provider-lines.js";
import { isHostedProfile } from "./capabilities/groups.js";

// Provider-neutral resolution. Keys live in the DB `providers` table (kind =
// harness provider id) or fall back to the provider's declared env vars.

export function providerInfo(id: string): ProviderInfo | undefined {
  const p = BUILTIN_PROVIDERS.find((b) => b.id === id);
  return p && withSettings(p, { ollamaBaseUrl: getSetting("ollamaBaseUrl"), nousBaseUrl: getSetting("nousBaseUrl") });
}

// Seed a DB provider row for every builtin whose env key is present, so a host
// that DID set an env key is usable without opening Settings. Keys are normally
// entered in the UI; this is just a convenience fallback. First one becomes default.
export async function ensureSeedProviders(): Promise<void> {
  const existing = listProviders();
  let seededDefault = existing.some((p) => p.isDefault);
  for (const p of BUILTIN_PROVIDERS) {
    const envKey = p.envKeys?.map((k) => process.env[k]?.trim()).find(Boolean) || null;
    if (!envKey) continue;
    const row = existing.find((e) => e.kind === p.id);
    if (!row) {
      await createProvider({ name: p.name, kind: p.id, apiKey: envKey, isDefault: !seededDefault });
      seededDefault = true;
    } else if (!row.hasKey) {
      await updateProvider(row.id, { apiKey: envKey });
    }
  }
}

/** OpenCode Go's subscription credential lives in the local OpenCode CLI store
 *  (`opencode auth login`). Its active OAuth access token is accepted by the
 *  Go inference endpoint the same way as an API key (Bearer), so the app uses
 *  the owner's GO subscription for Iceman Contributor Free without asking
 *  for a second key. Read-only; never copied into app settings. */
function opencodeGoSubscriptionKey(): string | null {
  // Tests use temp homes and assert key-less behavior: never read the real CLI store there.
  if (process.env.VITEST) return null;
  const dbPath = join(homedir(), ".local", "share", "opencode", "opencode.db");
  if (!existsSync(dbPath)) return null;
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = db.prepare("SELECT value FROM credential WHERE integration_id = 'opencode' AND active = 1 ORDER BY time_updated DESC LIMIT 1").get() as { value?: string } | undefined;
      if (!row?.value) return null;
      const v = JSON.parse(row.value) as { type?: string; access?: unknown; expires?: unknown };
      if (v.type !== "oauth" || typeof v.access !== "string" || !v.access.trim()) return null;
      if (typeof v.expires === "number" && v.expires > 0 && v.expires <= Date.now()) return null;
      return v.access.trim();
    } finally { db.close(); }
  } catch { return null; }
}

// Decrypted key for a provider id: DB row first, then the provider's env vars,
// then (for OpenCode Go) the signed-in OpenCode CLI subscription token.
function getProviderKey(providerId: string): string | null {
  const row = listProviders().find((p) => p.kind === providerId);
  const dbKey = row ? getProviderApiKey(row.id) : null;
  if (dbKey) return dbKey;
  const info = providerInfo(providerId);
  const envKey = info?.envKeys?.map((k) => process.env[k]?.trim()).find(Boolean) || null;
  if (envKey) return envKey;
  return providerId === "opencode-go" ? opencodeGoSubscriptionKey() : null;
}

export interface ResolvedLive {
  provider: ProviderInfo;
  model: string;
  apiKey: string | null;
  /** User's effort override, or undefined = auto (lowest, for smoothest voice). */
  effort?: Effort;
  /** The effort picker said "none": this spoken turn sends no thinking. */
  reasoningOff?: boolean;
}

/**
 * How hard a spoken turn thinks, in the form its provider accepts. Auto lets
 * each model's own default stand: OpenAI gets "minimal" (it cannot switch
 * thinking off), Anthropic gets no thinking block, and Ollama gets nothing at
 * all, so a thinking model thinks. A model with no reasoning channel gets
 * nothing, because OpenAI and Ollama both reject a reasoning setting on one.
 */
export function liveReasoning({ provider, model, effort, reasoningOff }: ResolvedLive, opts?: { thinking?: boolean }): Pick<ChatRequest, "effort" | "reasoningEffort"> {
  // Ollama thinking models default ON in their Modelfile (Bonsai, Qwen3.5,
  // Qwen4, Gemma4, AliceG4U all ship thinking=true). Auto sends nothing and
  // the model's own thinking stands — the owner chooses, up top, when a
  // spoken turn should think less or not at all ("none" in the effort picker
  // arrives as reasoningOff). A chosen effort still needs a reasoning model
  // to land on; a model with no thinking channel gets nothing. Verified
  // against Ollama 0.40.22: reasoning effort "none" yields message-only
  // output, reasoning_tokens 0. Local Ollama's /api/show capability list is
  // authoritative when the caller supplies it: a name like
  // "nemotron-3.5-bolt-16k:latest" says nothing about whether it thinks.
  if (provider.id === "ollama" || provider.id === "ollama-cloud") {
    const canThink = opts?.thinking ?? isReasoningModel(model);
    if (reasoningOff) return canThink ? { reasoningEffort: "none" } : {};
    if (effort) return canThink ? { reasoningEffort: effort } : {};
    return {};
  }
  if (!isReasoningModel(model)) return {};
  if (provider.protocol === "openai") return { reasoningEffort: reasoningOff ? "none" : effort ?? "minimal" };
  // Inception's /chat/completions is the one Chat Completions endpoint that
  // takes reasoning_effort: instant/low/medium/high. Auto picks "instant" —
  // the lowest-latency setting, made for voice — and a picker choice lands as
  //-is. "none" is not in the API enum, so an inherited off/none falls back to
  // auto instead of sending a value Inception would reject.
  if (provider.id === "inception") {
    const level = effort === "low" || effort === "medium" || effort === "high" ? effort : "instant";
    return { reasoningEffort: level };
  }
  return reasoningOff ? {} : effort ? { effort } : {};
}

/** API mode as the whole app resolves it: the provider the person chose, even
 *  one that cannot run yet, so the turn fails naming the fix instead of quietly
 *  answering from a provider they never picked. */
export function resolveLive(): ResolvedLive {
  const { provider, model, effort, reasoningOff } = resolveApiMode(getAllSettings(), listProviders(), (p) => !!envKeyFor(p));
  return { provider, model, apiKey: getProviderKey(provider.id), effort, reasoningOff };
}

/** One named provider + model, resolved the same way `resolveLive` resolves
 *  the configured pair: a character's own brain. Null when the provider is
 *  not a known builtin or no model was named. */
export function resolveLiveFor(providerId: string, model: string): ResolvedLive | null {
  const provider = providerInfo(providerId.trim());
  const m = model.trim();
  if (!provider || !m) return null;
  return { provider, model: m, apiKey: getProviderKey(provider.id) };
}

/** Short-lived live model list per provider, used only to resolve a provider's
 *  own default when no model was picked. A failure returns [] (never a frozen
 *  guess); the caller reports the provider's real error if it needs one. */
const liveModelCache = new Map<string, { at: number; ids: string[] }>();
const LIVE_MODEL_TTL = 5 * 60_000;

export async function liveModelIds(providerId: string): Promise<string[]> {
  const provider = providerInfo(providerId.trim());
  if (!provider) return [];
  const cached = liveModelCache.get(provider.id);
  if (cached && Date.now() - cached.at < LIVE_MODEL_TTL) return cached.ids;
  try {
    const models = await fetchModels(provider, getProviderKey(provider.id) ?? undefined);
    const ids = models.map((m) => m.id).filter(Boolean);
    if (ids.length) liveModelCache.set(provider.id, { at: Date.now(), ids });
    return ids;
  } catch {
    return cached?.ids ?? [];
  }
}

/** A provider+model brain, asking the provider's own live list for the default
 *  when no model was named (a provider-only Cast line, a hosted brain with no
 *  frozen id, a character's provider-only brain). */
export async function resolveLiveWithDefault(providerId: string, model = ""): Promise<ResolvedLive | null> {
  const provider = providerInfo(providerId.trim());
  if (!provider) return null;
  let m = model.trim();
  if (!m) {
    const ids = await liveModelIds(provider.id);
    // On a free-only lane (OpenCode Go/Zen, OpenRouter) never pick a paid row
    // by accident: take the first row the lane offers that costs nothing.
    m = (ids.find((id) => isFreeModel(provider.id, id)) ?? ids[0]) ?? "";
  }
  if (!m) return null;
  return { provider, model: m, apiKey: getProviderKey(provider.id) };
}

/** One provider's own pick, resolved as the configured pair is: an empty model
 *  takes the provider's recommended default, so a provider alone is a whole
 *  answer. Null when the provider is not a known builtin. */
export function resolveLivePick(providerId: string, model: string, effort: string): ResolvedLive | null {
  const provider = providerInfo(providerId.trim());
  if (!provider) return null;
  const r = resolveApiMode({ liveProviderId: provider.id, liveModel: model.trim(), liveEffort: effort }, listProviders(), (p) => !!envKeyFor(p));
  return { provider: r.provider, model: r.model, apiKey: getProviderKey(provider.id), effort: r.effort, reasoningOff: r.reasoningOff };
}

/** Whether a resolved brain can actually take a turn: a model is named, and
 *  it is keyless or a key is at hand. */
/** Whether a resolved brain can actually take a turn: a model is named, and
 *  it is keyless or a key is at hand. */
export function liveReady(live: ResolvedLive | null): boolean {
  return !!live?.model && (!!live.apiKey || !!live.provider.keyless);
}

/** The website's own cast → brain map (Settings → Website, hosted profile
 *  only): what each character answers on for visitors, and the name the site
 *  shows for that model. Owner-set, never a visitor's. */
export interface HostedBrain {
  provider: string; model: string; label?: string;
  /** The site's face and voice for this character, overriding the card's:
   *  a portrait URL (e.g. /portraits/x.png) and a cloned voice profile id. */
  portrait?: string; ttsVoice?: string; ttsMode?: "browser" | "server";
}

/** The call lines a call can run on: the owner's Cast lines plus one automatic
 *  line for every configured API key that has no line of its own. */
export function callLines(): CallLine[] {
  return effectiveCallLines();
}

/** The line a call runs on when none was picked for it. */
export function defaultLineId(): string {
  const lines = callLines();
  const saved = getSetting("callLine")?.trim();
  return lineById(lines, saved).id;
}

/** A Cast line that can only answer through its operator's coding agent: an
 *  agent card with no brain of its own and no provider line (SpaceX Free →
 *  Cursor, The Octocat Free → Copilot, Codex, Carlton). Null for provider
 *  lines and for characters that answer through inference. */
export function cliAgentOnlyLineFor(operator: string, cardHasOwnBrain: boolean): CallLine | undefined {
  if (cardHasOwnBrain) return undefined;
  const line = callLines().find((l) => l.operator === operator);
  return line && !line.provider ? line : undefined;
}

export function hostedBrains(): Record<string, HostedBrain> {
  let raw: unknown;
  try { raw = JSON.parse(getSetting("hostedBrains") || "{}"); } catch { return {}; }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, HostedBrain> = {};
  for (const [id, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!v || typeof v !== "object") continue;
    const { provider, model, label, portrait, ttsVoice } = v as Record<string, unknown>;
    const p = typeof provider === "string" ? provider.trim() : "";
    const m = typeof model === "string" ? model.trim() : "";
    const img = typeof portrait === "string" ? portrait.trim() : "";
    const voice = typeof ttsVoice === "string" ? ttsVoice.trim() : "";
    const lbl = typeof label === "string" ? label.trim() : "";
    if (!p && !m && !img && !voice && !lbl) continue;
    out[id] = {
      provider: p, model: m,
      ...(lbl ? { label: lbl } : {}),
      ...(typeof portrait === "string" && portrait.trim() ? { portrait: portrait.trim() } : {}),
      ...(typeof ttsVoice === "string" && ttsVoice.trim() ? { ttsVoice: ttsVoice.trim() } : {}),
    };
  }
  return out;
}

/** Whether cloned voices may be used in calls (Settings → Audio's checkbox).
 *  Unset keeps the owner's desktop on the clones they made, while the website
 *  ships the stock browser voices: a clone renders on this machine at about
 *  real time, the stock ones ~6x faster in the visitor's browser on WebGPU.
 *  The reading of this setting lives here alone, so both profiles agree. */
export const clonedVoicesEnabled = (): boolean => {
  const v = getSetting("clonedVoices")?.trim();
  return v ? v === "1" : !isHostedProfile();
};

/** The cloned voice profile the owner assigned to this character
 *  (Settings → Audio → Use this voice → character), if any and if cloned
 *  voices are enabled. */
export function characterVoiceFor(characterId: string): string | undefined {
  if (!clonedVoicesEnabled()) return undefined;
  let raw: unknown;
  try { raw = JSON.parse(getSetting("characterVoices") || "{}"); } catch { return undefined; }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const v = (raw as Record<string, unknown>)[characterId];
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

/** The speaking-rate multiplier the owner assigned to this character
 *  (Settings → Cast, beside the name), if any: 1.13 speaks 13% faster. */
export function characterSpeedFor(characterId: string): number | undefined {
  let raw: unknown;
  try { raw = JSON.parse(getSetting("characterSpeeds") || "{}"); } catch { return undefined; }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const v = (raw as Record<string, unknown>)[characterId];
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 0.5 && n <= 2 && n !== 1 ? n : undefined;
}

/** The brain the website gave this character, if any: resolved like any other
 *  brain, so a missing key fails by name instead of quietly borrowing one. */
export function hostedBrainFor(characterId: string): ResolvedLive | null {
  const b = hostedBrains()[characterId];
  return b && b.provider && b.model ? resolveLiveFor(b.provider, b.model) : null;
}

/** The website brain for a character, resolving the provider's live default
 *  when the owner saved no model id. */
export async function hostedBrainForTurn(characterId: string): Promise<ResolvedLive | null> {
  const b = hostedBrains()[characterId];
  if (!b?.provider) return null;
  return resolveLiveWithDefault(b.provider, b.model);
}
