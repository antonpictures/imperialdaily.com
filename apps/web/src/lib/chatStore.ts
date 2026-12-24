"use client";

import { create } from "zustand";
import { mergeToolCall, type SseEvent, type ToolCallState } from "@companion/shared";

// Minimal transcript store for the live call. useLiveSession drives it
// imperatively (liveUserTurn / liveText / liveReason / liveEvent / liveFinish);
// the TranscriptPanel reads it via useChat(). Assistant content is kept as an
// ORDERED list of parts (reasoning · tool · spoken text) so the panel renders the
// turn the way it happened — thinking and tool use interleaved, then the answer —
// instead of piling tools on top. Spoken text is set word-by-word, paced to the
// VOICE (not the generated stream), so it always equals what was actually said.

// `at`: when the part began (epoch ms), live parts only; times the work groups.
export type Part = (
  | { kind: "text"; text: string }
  | { kind: "reasoning"; text: string }
  | { kind: "tool"; id?: string; tool: string; summary?: string; detail?: string; done: boolean }
  // Rich ACP tool call (coding agents) — status/kind/diffs/terminal/raw input.
  // A downloaded file delivered in this turn: shown as a clickable link/card
  // directly in the reply, never hidden inside a folded work block.
  | { kind: "file"; url: string; name: string; mime?: string; bytes?: number }
  | { kind: "acp_tool"; call: ToolCallState }
) & { at?: number };

export interface ChatMsg {
  id: string;
  role: "user" | "assistant";
  text: string;   // user turns only
  wordsAt?: number[]; // a spoken user turn: each captionWords(text) word's onset, ms into its audio
  speaker?: string; // a spoken user turn with the voiceprint on: "you" or "other N"
  speakerName?: string; // display name stamped at persist/speak time ("Ledger", your own Imperial Daily name)
  aside?: boolean; // heard, judged side talk and not sent (voiceEngine onSideTalk); never saved
  judged?: string; // a spoken user turn's side talk judgment id in the agent's log, when that is on
  notForYou?: boolean; // the user marked this spoken turn "Not for you" (side talk); not saved
  typed?: boolean; // sent from the composer rather than spoken
  pasted?: boolean; // pasted into the composer, not written: content to work on, never their own words
  images?: string[]; // a typed turn's attached images, as data URLs; not saved
  parts: Part[];  // assistant turns only
  done: boolean;
  endedAt?: number; // a live assistant turn: when it finished (epoch ms)
}

interface ChatState {
  byChat: Record<string, ChatMsg[]>;
  _set: (chatId: string, fn: (msgs: ChatMsg[]) => ChatMsg[]) => void;
}

let seq = 0;
const nextId = () => `m${++seq}`;

export const useChatState = create<ChatState>((set) => ({
  byChat: {},
  _set: (chatId, fn) =>
    set((s) => {
      const cur = s.byChat[chatId] ?? [];
      const next = fn(cur);
      return next === cur ? s : { byChat: { ...s.byChat, [chatId]: next } };
    }),
}));

// Identity-preserving: untouched messages keep their object, and a no-op patch
// keeps the ARRAY — so memoized rows skip re-render during per-frame streaming.
function patch(chatId: string, id: string, fn: (m: ChatMsg) => ChatMsg) {
  useChatState.getState()._set(chatId, (msgs) => {
    let changed = false;
    const next = msgs.map((m) => {
      if (m.id !== id) return m;
      const r = fn(m);
      if (r !== m) changed = true;
      return r;
    });
    return changed ? next : msgs;
  });
}

export const chatStore = {
  // A sentence the side talk check dropped, shown so the user can send it anyway;
  // said over a reply still coming in, it goes above that reply, which stays last.
  aside(chatId: string, text: string, speaker?: string, judged?: string) {
    const m: ChatMsg = { id: nextId(), role: "user", text, speaker, judged, aside: true, parts: [], done: true };
    useChatState.getState()._set(chatId, (msgs) => {
      const last = msgs[msgs.length - 1];
      return last?.role === "assistant" && !last.done ? [...msgs.slice(0, -1), m, last] : [...msgs, m];
    });
  },
  // Takes a dropped sentence back out, as it is sent after all. O(messages).
  takeAside(chatId: string, id: string): ChatMsg | undefined {
    const m = useChatState.getState().byChat[chatId]?.find((x) => x.id === id && x.aside);
    if (m) useChatState.getState()._set(chatId, (msgs) => msgs.filter((x) => x !== m));
    return m;
  },
  // A spoken turn the user says was not for the agent. Returns its judgment id,
  // and whether it is the last user turn (the reply under way answers it). O(messages).
  notForYou(chatId: string, id: string): { judged?: string; last: boolean } | undefined {
    const msgs = useChatState.getState().byChat[chatId] ?? [];
    const i = msgs.findIndex((x) => x.id === id && x.role === "user" && !x.aside);
    if (i < 0) return undefined;
    patch(chatId, id, (m) => (m.notForYou ? m : { ...m, notForYou: true }));
    return { judged: msgs[i]!.judged, last: !msgs.slice(i + 1).some((x) => x.role === "user" && !x.aside) };
  },
  // Commit a completed user turn and open a fresh assistant turn; returns its id.
  liveUserTurn(chatId: string, text: string, wordsAt?: number[], speaker?: string, judged?: string, typed?: { images: string[] }, speakerName?: string, pasted?: boolean): string {
    const userId = nextId();
    const asstId = nextId();
    useChatState.getState()._set(chatId, (msgs) => [
      ...msgs,
      { id: userId, role: "user", text, wordsAt, speaker, judged, ...(typed && { typed: true, images: typed.images }), ...(pasted && { pasted: true }), ...(speakerName && { speakerName }), parts: [], done: true },
      { id: asstId, role: "assistant", text: "", parts: [], done: false },
    ]);
    return asstId;
  },
  // Open an assistant turn with no user turn before it: server-initiated speech
  // (a proactive remark) voices through the normal events but nothing ever
  // committed a user turn, so without this the words have no message to print
  // into — heard but never shown. Returns the new turn's id.
  liveServerTurn(chatId: string): string {
    const asstId = nextId();
    useChatState.getState()._set(chatId, (msgs) => [
      ...msgs,
      { id: asstId, role: "assistant", text: "", parts: [], done: false },
    ]);
    return asstId;
  },
  /** Stamp who is answering the live assistant turn (speaker_changed). */
  setSpeakerName(chatId: string, id: string, speakerName: string) {
    patch(chatId, id, (m) => (m.speakerName === speakerName ? m : { ...m, speakerName }));
  },
  // Set the text of the CURRENT (trailing) spoken segment. A tool/reasoning part
  // "closes" the segment, so the next liveText starts a fresh text part after it —
  // that's what interleaves speech and tool activity in spoken order.
  liveText(chatId: string, id: string, text: string) {
    patch(chatId, id, (m) => {
      const parts = m.parts.slice();
      const last = parts[parts.length - 1];
      if (last?.kind === "text") { if (last.text === text) return m; parts[parts.length - 1] = { ...last, text }; }
      else parts.push({ kind: "text", text, at: Date.now() });
      return { ...m, parts };
    });
  },
  // Streamed reasoning — appended to the trailing reasoning part (or a new one).
  liveReason(chatId: string, id: string, delta: string) {
    patch(chatId, id, (m) => {
      const parts = m.parts.slice();
      const last = parts[parts.length - 1];
      if (last?.kind === "reasoning") parts[parts.length - 1] = { ...last, text: last.text + delta };
      else parts.push({ kind: "reasoning", text: delta, at: Date.now() });
      return { ...m, parts };
    });
  },
  /** Drop an assistant bubble that finished with no spoken text or work parts
   *  (e.g. a quiet watch-together check) instead of leaving an empty name row. */
  dropEmpty(chatId: string, id: string) {
    useChatState.getState()._set(chatId, (msgs) => {
      const m = msgs.find((x) => x.id === id);
      if (!m || m.role !== "assistant" || m.text.trim() || m.parts.length) return msgs;
      return msgs.filter((x) => x.id !== id);
    });
  },
  // Fold a tool event into the assistant turn (ordered where it happened).
  liveEvent(chatId: string, id: string, e: SseEvent) {
    if (e.type === "file_link") {
      patch(chatId, id, (m) => m.parts.some((p) => p.kind === "file" && p.url === e.url) ? m : {
        ...m,
        parts: [...m.parts, { kind: "file", url: e.url, name: e.name, ...(e.mime && { mime: e.mime }), ...(e.bytes !== undefined && { bytes: e.bytes }), at: Date.now() }],
      });
    } else if (e.type === "tool_start") {
      patch(chatId, id, (m) => ({ ...m, parts: [...m.parts, { kind: "tool", id: e.id, tool: e.tool, summary: e.summary, done: false, at: Date.now() }] }));
    } else if (e.type === "tool_done") {
      patch(chatId, id, (m) => ({
        ...m,
        parts: m.parts.map((p) => (p.kind === "tool" && p.id === e.id ? { ...p, detail: e.detail, done: true } : p)),
      }));
    } else if (e.type === "acp_tool_call") {
      // Upsert by id — an agent may re-send a full snapshot for an open call.
      patch(chatId, id, (m) => upsertAcpTool(m, e.call.id, () => e.call));
    } else if (e.type === "acp_tool_update") {
      patch(chatId, id, (m) => upsertAcpTool(m, e.delta.id, (prev) => mergeToolCall(prev, e.delta)));
    }
  },
  liveFinish(chatId: string, id: string) {
    patch(chatId, id, (m) =>
      m.done ? m : {
        ...m,
        done: true,
        endedAt: Date.now(),
        parts: m.parts.map((p) =>
          p.kind === "tool" && !p.done ? { ...p, done: true }
          // A dead turn can't finish its calls — settle, don't spin forever.
          : p.kind === "acp_tool" && (p.call.status === "pending" || p.call.status === "in_progress")
            ? { ...p, call: { ...p.call, status: "canceled" as const } }
          : p),
      },
    );
  },
  // Seed the transcript from saved messages (resuming a conversation), preserving
  // the order text and tools appeared in.
  preload(chatId: string, messages: Array<{ id: string; role: string; content: Array<{ type: string; text?: string; wordsAt?: number[]; speaker?: string; typed?: boolean; speakerName?: string; tool?: string; url?: string; name?: string; mime?: string; bytes?: number; call?: ToolCallState }> }>) {
    const msgs: ChatMsg[] = [];
    for (const m of messages) {
      if (m.role !== "user" && m.role !== "assistant") continue;
      if (m.role === "user") {
        const blocks = m.content.filter((b) => b.type === "text");
        const text = blocks.map((b) => b.text ?? "").join("").trim();
        if (text) msgs.push({ id: m.id, role: "user", text, wordsAt: blocks.length === 1 ? blocks[0]!.wordsAt : undefined, speaker: blocks.length === 1 ? blocks[0]!.speaker : undefined, speakerName: blocks.find((b) => b.speakerName)?.speakerName, typed: blocks.some((b) => b.typed) || undefined, parts: [], done: true });
        continue;
      }
      const parts: Part[] = [];
      for (const b of m.content) {
        if (b.type === "text" && b.text?.trim()) {
          const last = parts[parts.length - 1];
          if (last?.kind === "text") last.text += b.text;
          else parts.push({ kind: "text", text: b.text });
        } else if (b.type === "tool") {
          parts.push({ kind: "tool", tool: b.tool ?? "", done: true });
        } else if (b.type === "file" && b.url) {
          if (!parts.some((p) => p.kind === "file" && p.url === b.url)) {
            parts.push({ kind: "file", url: b.url, name: b.name ?? "file", ...(b.mime && { mime: b.mime }), ...(b.bytes !== undefined && { bytes: b.bytes }) });
          }
        } else if (b.type === "acp_tool" && b.call) {
          parts.push({ kind: "acp_tool", call: b.call });
        }
      }
      const speakerName = m.content.find((b) => b.type === "text" && b.speakerName)?.speakerName;
      if (parts.length) msgs.push({ id: m.id, role: "assistant", text: "", ...(speakerName && { speakerName }), parts, done: true });
    }
    useChatState.getState()._set(chatId, () => msgs);
  },
  // Like preload, but ONLY if the transcript is still empty. Used by a session/load
  // reload_history refetch: the empty-check + replace is synchronous, so it can't
  // clobber a live turn the user started while the async refetch was in flight.
  preloadIfEmpty(chatId: string, messages: Array<{ id: string; role: string; content: Array<{ type: string; text?: string; tool?: string; url?: string; name?: string; mime?: string; bytes?: number; call?: ToolCallState }> }>) {
    if ((useChatState.getState().byChat[chatId] ?? []).length > 0) return;
    this.preload(chatId, messages);
  },
};

/** Replace-or-append the acp_tool part with this id (scanning from the end —
 *  recent calls are the live ones). Returns a new message object. */
function upsertAcpTool(m: ChatMsg, id: string, next: (prev?: ToolCallState) => ToolCallState): ChatMsg {
  const parts = m.parts.slice();
  for (let i = parts.length - 1; i >= 0; i--) {
    const p = parts[i]!;
    if (p.kind === "acp_tool" && p.call.id === id) {
      parts[i] = { kind: "acp_tool", call: next(p.call), at: p.at };
      return { ...m, parts };
    }
  }
  parts.push({ kind: "acp_tool", call: next(undefined), at: Date.now() });
  return { ...m, parts };
}

/** Identity of a turn for repeat detection: spoken vs typed (and how many images a
 *  typed turn carries), words normalised — so "Hello   Alice" is "hello alice". */
export function turnKey(text: string, typed: number | false): string {
  return `${typed === false ? "s" : `t${typed}`}:${text.trim().toLowerCase().replace(/\s+/g, " ")}`;
}

/** How long after a turn the same words again count as the same speech reported
 *  twice, not a person repeating themselves (a genuine repeat lands after the
 *  reply, seconds later). */
const REPEAT_TURN_MS = 2000;

/** Words of a turn key, punctuation stripped: STT interim and final transcripts
 *  of one utterance differ by a word or a comma ("so time now they offer seat"
 *  vs "it's so time now. they offer seat."), never by much. */
const keyWords = (key: string): string[] =>
  key.slice(key.indexOf(":") + 1).toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, "").split(/\s+/).filter(Boolean);

/** True when `key` was already committed within the window: the engine (or a
 *  second one) delivered one utterance twice, so the copy must neither print
 *  nor send again. Exact matches always count; near-matches count when one
 *  transcript covers the other (interim vs final) or they share nearly all
 *  their words — a real repeat minutes later, or a new sentence, still goes. */
export function isRepeatTurn(prev: { key: string; at: number } | null, key: string, now: number): boolean {
  if (!prev || now - prev.at >= REPEAT_TURN_MS) return false;
  if (prev.key === key) return true;
  const a = keyWords(prev.key), b = keyWords(key);
  if (!a.length || !b.length) return false;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  // Interim vs final: the shorter is contained in the longer ("so time now
  // they offer seat" inside "its so time now they offer seat").
  if (short.length / long.length >= 0.6) {
    const joined = ` ${long.join(" ")} `;
    if (joined.includes(` ${short.join(" ")} `)) return true;
  }
  // One-word corrections ("all news" vs "old news"): nearly all words shared.
  const inLong = new Set(long);
  const shared = short.filter((w) => inLong.has(w)).length;
  return shared / long.length >= 0.8 && short.length / long.length >= 0.6;
}

const EMPTY: ChatMsg[] = [];
/** Subscribe a component to a chat's transcript. */
export function useChat(chatId: string): ChatMsg[] {
  return useChatState((s) => s.byChat[chatId] ?? EMPTY);
}
