import { isAgentId, type AgentId } from "@companion/shared";
import { explicitCallLines } from "./effectiveLines";

// Where a Cast-menu pick goes. In a live call the server leads the switch
// (sendLine); otherwise — the lobby, or just after hang-up when no call is
// open to send to — the pick is local store state, re-applied on connect by
// onLineChanged. Deciding by the stale presence of sendLine instead made
// every row dead after hang-up: the send went to a closed client and the
// local pick never happened.
export function castPick(inCall: boolean, row: { id: string; operator: string }): { server: string | null; local: { activeLine: string; activeSpeaker: string } | null } {
  return inCall
    ? { server: row.id, local: null }
    : { server: null, local: { activeLine: row.id, activeSpeaker: row.operator } };
}

/** A Cast line as a pick sees it: the live rows carry a provider/model, the
 *  ticker's may only know the line id and its operator. */
export interface PickRow { id: string; operator: string; provider?: string; model?: string }

/** What a Cast pick writes besides the live pick itself. The website writes
 *  nothing: a visitor's pick belongs to the visit. On the desktop every line
 *  (clearing any agent bind) is the call's own inference, saved as the default
 *  call line in the lobby; it never rewrites the API-mode default in Settings,
 *  which is what the app serves online. Mid-call, the server already leads and
 *  nothing is saved. */
export function lineChoiceWrites(row: PickRow, ctx: { hosted: boolean; inCall: boolean }): { bind?: AgentId | null; settings?: Record<string, string> } {
  if (ctx.hosted) return {};
  if (row.provider) return { bind: null, ...(ctx.inCall ? {} : { settings: { callLine: row.id } }) };
  if (isAgentId(row.operator)) return { bind: row.operator };
  if (!ctx.inCall) return { settings: { callLine: row.id } };
  return {};
}

/** The one checked line in the Cast menu: the live/lobby pick wins; the
 *  legacy provider+model match is only a fallback when nothing was picked;
 *  then the saved default. Exactly one id, so exactly one checkmark — the
 *  old code OR-ed the pick and the provider match and showed two. */
export function checkedLineIdFor(activeLine: string | undefined, providerMatchId: string | undefined, defaultLineId: string | undefined): string | undefined {
  return activeLine ?? providerMatchId ?? defaultLineId;
}

/** checkedLineIdFor over a roster: an id that is not a row never wins, so the
 *  checkmark can't sit on a line the menu does not show. */
export function selectedLineId(rows: readonly { id: string }[], activeLine?: string, providerMatchId?: string, defaultLineId?: string): string | undefined {
  const inRows = (id?: string) => !!id && rows.some((l) => l.id === id);
  return checkedLineIdFor(
    inRows(activeLine) ? activeLine : undefined,
    inRows(providerMatchId) ? providerMatchId : undefined,
    inRows(defaultLineId) ? defaultLineId : rows[0]?.id,
  );
}

/** What picking a model on the model chip writes: the selected Cast line's
 *  own model when it is a saved line, else the API-mode default (with the
 *  provider the pick was listed for). A call line never rewrites the default
 *  the app serves online. */
export function modelChoiceWrites(line: { id: string; provider?: string } | undefined, model: string, rawCallLines: string | undefined): Record<string, string> {
  const saved = explicitCallLines(rawCallLines);
  if (line && saved.some((l) => l.id === line.id))
    return { callLines: JSON.stringify(saved.map((l) => (l.id === line.id ? { ...l, model } : l))) };
  return { liveModel: model, ...(line?.provider ? { liveProviderId: line.provider } : {}) };
}

/** The cast member a user utterance names (name, alias, or first real word),
 *  for choosing their voice before the server's speaker_changed lands. Pure. */
export function addressedCast<T extends { id: string; name: string; aliases?: string[] }>(text: string, cast: readonly T[]): T | undefined {
  const STOP = new Set(["the", "a", "an", "of", "is", "and", "at", "in", "for", "to"]);
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  let best: { card: T; at: number; len: number } | undefined;
  for (const card of cast) {
    const names = [card.name];
    for (const w of card.name.trim().split(/\s+/).filter(Boolean)) {
      const clean = w.replace(/['’]s$/i, "").replace(/[^A-Za-z0-9'-]/g, "");
      if (!clean || STOP.has(clean.toLowerCase())) continue;
      if (clean.toLowerCase() !== card.name.trim().toLowerCase()) names.push(clean);
      break;
    }
    for (const n of [card.id, ...(card.aliases ?? []), ...names]) {
      if (!n) continue;
      const m = new RegExp(`\\b${escape(n)}\\b`, "i").exec(text);
      if (!m) continue;
      const cand = { card, at: m.index, len: n.length };
      if (!best || cand.at < best.at || (cand.at === best.at && cand.len > best.len)) best = cand;
    }
  }
  return best?.card;
}

/** What a server `line_changed` means while a fresh socket is still applying
 *  the client's line. The FIRST echo can be the server's own default from
 *  session boot: a lobby pick would be overwritten by it, so re-send that
 *  pick once and ignore the stale echo. After that, the server is
 *  authoritative — an in-call pick's echo must never be bounced back to the
 *  old line, and a rejected pick must never turn into a re-send loop. */
export function lineEchoFor(awaitingFirst: boolean, current: string | undefined, incoming: string): { apply: boolean; resend: string | null } {
  return awaitingFirst && current && current !== incoming
    ? { apply: false, resend: current }
    : { apply: true, resend: null };
}
