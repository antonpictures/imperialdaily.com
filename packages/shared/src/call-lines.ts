// A call LINE: the inference channel a whole call runs on. Every character on
// the call is served by the same line; what changes between lines is who
// operates it (the lead character), whose credits pay, and how fast or good it
// is. The cast does not change with the line.
//
// The list is the owner's (Settings → Website, hosted profile), stored as JSON
// in the `callLines` setting. These seeds are what a fresh install shows.

export interface CallLine {
  /** Stable id, also the operator's character id ("alice", "hermes", …). */
  id: string;
  /** The name visitors see ("Alice of SIFTA Free"). */
  name: string;
  /** The lead character for this line: who greets and chairs on it. */
  operator: string;
  /** Inference, in the app's provider vocabulary. Empty on a CLI-agent line
   *  (the agent binary itself is the channel). */
  provider: string;
  model: string;
  /** A coding-agent line's model override; absent: the agent's own default. */
  agentModel?: string;
  /** Optional second channel when the first is out of credits. */
  fallbackProvider?: string;
  fallbackModel?: string;
}

export const DEFAULT_CALL_LINES: readonly CallLine[] = [
  { id: "alice", name: "Alice of SIFTA Free", operator: "alice", provider: "ollama", model: "" },
  { id: "hermes", name: "Solar SIFTA Free", operator: "hermes", provider: "openrouter", model: "" },
  { id: "nvidia", name: "Jensen's Girlfriend Free", operator: "maria", provider: "nvidia", model: "" },
  { id: "radius", name: "Radius", operator: "radius", provider: "radius", model: "" },
  { id: "opencode", name: "Cleopatra OC Free", operator: "opencode", provider: "", model: "" },
  { id: "kiro", name: "Carlton Free", operator: "kiro", provider: "", model: "" },
  { id: "codex", name: "Codex Altman Free", operator: "codex", provider: "", model: "" },
  { id: "cursor", name: "SpaceX Free", operator: "cursor", provider: "", model: "" },
  { id: "copilot", name: "The Octocat Free", operator: "copilot", provider: "", model: "" },
];

const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/** A saved list, or the seeds. A bad entry is dropped, never guessed at. A saved
 *  list is the whole truth: once the owner saves, rows they removed stay
 *  removed, and names they set win over the seeds. */
export function parseCallLines(raw: string | undefined): CallLine[] {
  if (!raw || !raw.trim()) return [...DEFAULT_CALL_LINES];
  let v: unknown;
  try { v = JSON.parse(raw); } catch { return [...DEFAULT_CALL_LINES]; }
  if (!Array.isArray(v)) return [...DEFAULT_CALL_LINES];
  const out: CallLine[] = [];
  for (const r of v) {
    if (!r || typeof r !== "object") continue;
    const o = r as Record<string, unknown>;
    const id = str(o.id), name = str(o.name);
    if (!id || !name) continue;
    out.push({
      id, name,
      operator: str(o.operator) || id,
      provider: str(o.provider),
      model: str(o.model),
      ...(str(o.agentModel) ? { agentModel: str(o.agentModel) } : {}),
      ...(str(o.fallbackProvider) && str(o.fallbackModel) ? { fallbackProvider: str(o.fallbackProvider), fallbackModel: str(o.fallbackModel) } : {}),
    });
  }
  if (!out.length) return [...DEFAULT_CALL_LINES];
  // A new default line joins only until the owner saves: once a list is saved,
  // it is the whole truth, so a row they removed stays removed — and a row
  // they keep wins over the seed on every later load.
  return out;
}

/** The saved lines plus every seed they lack, appended in seed order. The one-time
 *  heal a settings store runs on itself (see the settings route): after it saves
 *  the result, a row the owner later removes stays removed, because the saved
 *  list — not this merge — is what loads from then on. */
export function withMissingDefaults(lines: readonly CallLine[]): CallLine[] {
  const have = new Set(lines.map((l) => l.operator));
  return [...lines, ...DEFAULT_CALL_LINES.filter((d) => !have.has(d.operator)).map((d) => ({ ...d }))];
}

/** Automatic lines for providers whose API key is configured get a stable id
 *  in this namespace. The line (and its host character) is derived from the
 *  key, never saved into the Cast list — so removing the key hides it and
 *  re-adding the same key brings the very same character back. */
const PROVIDER_LINE_PREFIX = "provider-";

export const providerLineId = (providerId: string): string => `${PROVIDER_LINE_PREFIX}${providerId}`;

export const isProviderLine = (line: Pick<CallLine, "id">): boolean => line.id.startsWith(PROVIDER_LINE_PREFIX);

/** The roster in reading order: the host's own line first, then the automatic
 *  key-backed lines (Inception…), then everything else as saved. Stable within
 *  each group, so a menu shows the same order everywhere. */
export function orderCallLines(lines: readonly CallLine[]): CallLine[] {
  const rank = (l: CallLine) => (l.operator === "alice" || l.id === "alice" ? 0 : isProviderLine(l) ? 1 : 2);
  return lines.map((l, i) => ({ l, i })).sort((a, b) => rank(a.l) - rank(b.l) || a.i - b.i).map((x) => x.l);
}

/** Saved lines plus one automatic line per active provider that does not
 *  already have a line. `providers` carries the name the owner gave the
 *  provider (or its registry name); `modelFor` its zero-click live model.
 *  Deliberately pure: the server and the browser derive the same roster from
 *  the same inputs, so removing a key hides the row everywhere at once. */
export function withProviderLines(
  lines: readonly CallLine[],
  providers: readonly { id: string; name: string }[],
  modelFor: (providerId: string) => string = () => "",
): CallLine[] {
  const covered = new Set(lines.map((l) => l.provider).filter(Boolean));
  const ids = new Set(lines.map((l) => l.id));
  const out = [...lines];
  let added = 0;
  for (const p of providers) {
    if (!p.id || covered.has(p.id)) continue;
    covered.add(p.id);
    const id = providerLineId(p.id);
    if (ids.has(id)) continue;
    ids.add(id);
    const name = p.name.trim() || p.id;
    out.push({ id, name, operator: id, provider: p.id, model: modelFor(p.id).trim() });
    added++;
  }
  // The inference characters read right after the host: Alice, then Inception,
  // then the rest of the cast. Only when an automatic line joined: a saved
  // roster with no provider keys keeps exactly the order the owner gave it.
  return added ? orderCallLines(out) : out;
}

/** The line by id, or the first one (a stale id never leaves a call brainless). */
export function lineById(lines: readonly CallLine[], id: string | null | undefined): CallLine {
  return lines.find((l) => l.id === id) ?? lines[0]!;
}

/** Whether a provider answers this line directly. The model is allowed to be
 *  blank — a seed that names a provider but no model means "whatever that lane's
 *  default is" (Alice's free lane: the local Ollama, on whichever model it
 *  recommends). Only a line with no provider at all is a CLI-agent line, run by
 *  the bound agent instead of by inference. */
export function lineHasBrain(line: CallLine): boolean {
  return !!line.provider;
}
