import { create } from "zustand";
import type { ModelProgress } from "./models";
import type { ErrorClass, Mood } from "@companion/shared";
import type { AgentId, AgentMeta, ElicitationWire, PermissionOption } from "./liveClient";
import type { CharacterWire } from "@companion/shared";
import type { TalkMode } from "@companion/flow-store";

export type LivePhase = "off" | "connecting" | "loading" | "reconnecting" | "idle" | "listening" | "thinking" | "speaking";

export interface DeviceOpt { id: string; label: string }
/** A message typed in the call, waiting for its turn: it goes once the agent
 *  is done and the user is not talking, never over either. */
export interface TypedDraft { id: string; text: string; images: { data: string; mime: string }[]; pasted?: boolean }
export interface PendingPermission { reqId: string; question: string; options: PermissionOption[]; expiresAt?: number; toolCallId?: string }

interface LiveState {
  active: boolean;
  /** The file browser tile is up: your own folder on this server. */
  filesOpen: boolean;
  phase: LivePhase;
  /** The brain's last shown mood: tints the orb, never spoken or stored. */
  mood: Mood | null;
  modelsDownloaded: boolean; // on-device models present (cached/warm) → skip download
  downloading: boolean;      // model download in progress on the pre-call screen
  downloadPct: number; // 0..1 model-download progress (phase === "loading")
  downloadLoaded: number; // bytes downloaded so far (across all models)
  downloadTotal: number;  // bytes total known so far
  downloadModels: ModelProgress[]; // per-model breakdown for the download UI
  muted: boolean;
  cameraOn: boolean;
  screenOn: boolean;
  screenStream: MediaStream | null;
  cameraStream: MediaStream | null;
  /** Background blur for the camera source: the model sees the person sharp and
   *  the ground around them blurred, so the room behind is never legible. Camera only. */
  blurBg: boolean;
  userCaption: string;
  userPartial: boolean; // true while the user caption is still interim (greyed)
  agentCaption: string;
  agentCaptionAt: number[]; // each caption word's onset (ms after agentCaptionStart): paces the word-by-word caption reveal
  agentCaptionStart: number; // performance.now() when the current agent chunk began voicing
  agentCaptionMs: number; // synthesized duration of the current chunk (ms), for word-span ends
  toolStatus: string; // the running tool in words ("" when none), drives the live "Searching the web…" cue
  holdUntil: number | null; // mid-thought pause held: epoch-ms when it auto-sends (drives "waiting for you… tap to send")
  pttActive: boolean;       // push-to-talk currently held (the global key, or the on-screen button)
  talk: { mode: TalkMode; keys: string[] }; // how you talk, from Flow's settings: the one mode Flow, Dictate and calls share, and the push-to-talk key as read
  warming: boolean;   // true from socket-open until the agent signals warm-ready → shows "Warming up…"
  boundAgent: AgentId | null;         // coding agent this conversation talks to (null = built-in brain)
  boundCwd: string;                   // project folder for the bound agent ("" = default/home)
  agentMeta: AgentMeta | null;        // the bound agent's selectable models + modes (once connected)
  agentConnecting: boolean;           // pre-call: connecting to the bound agent to fetch its models/modes
  permission: PendingPermission | null; // a bound agent's pending permission ask (chips + spoken)
  /** The bundled cast (Alice + her desks) the call picker offers; [] until fetched. */
  cast: CharacterWire[];
  castEnabled: boolean;
  /** Character ids on this call, host first. Reset to the host when a call ends. */
  participants: string[];
  /** Who is answering this turn (set by the server's speaker_changed). */
  activeSpeaker: string;
  /** Your display name in the transcript ("Imperial Daily #n" until renamed). */
  displayName: string;
  /** The host's current display name (Settings → General), for live stamps. */
  assistantName: string;
  /** Tell the server who is on the call — installed by useLiveSession while live. */
  sendParticipants?: (ids: string[]) => void;
  /** The call lines the site offers, and the one this thread runs on. */
  lines?: { id: string; name: string; operator: string; hasBrain: boolean; provider?: string; model?: string }[];
  activeLine?: string;
  sendLine?: (id: string) => void;
  todos: { text: string; done: boolean }[]; // the agent's working plan/checklist (ACP plan / update_todos)
  usage: { contextTokens: number; outputTokens?: number; contextSize?: number; costUsd: number } | null; // latest turn usage
  // Live output of client-hosted ACP terminals, keyed by terminalId. Tail-capped;
  // cleared on teardown. ToolCallCard reads these while a command runs.
  terminals: Record<string, TermBuf>;
  // A pending agent elicitation (login URL / input form), one at a time.
  elicitation: ElicitationWire | null;
  typedQueue: TypedDraft[];
  /** Desktop share menu: open while the Share button's screen/window list
   *  shows. The picker fetches the sources itself when it opens. The browser
   *  never sets this — its native picker does the job. */
  screenPickerOpen: boolean;
  /** The screen currently shared (its desktopCapturer id), for the menu's mark. */
  sharedSourceId: string | null;
  /** A call with no voice loop: typed turns only, because this browser cannot run
   *  the models (the call says why). No mic, no orb speech, no captions. */
  textOnly: boolean;
  /** A text-only call still talks: finished replies are read with the OS voice
   *  (window.speechSynthesis — zero download). Off = silent reading. */
  browserVoice: boolean;
  error?: string;
  /** Why `error` happened, when the brain said. Cleared by any write of `error` that does not carry one. */
  errorCode?: ErrorClass;
  /** The start failure cannot be fixed by trying again — the page's voice-engine
   *  files are stale; the error card offers a full reload instead. */
  errorReload?: boolean;
  micId?: string;
  /** The mic the call fell back from (unplugged mid-call): returned to if it
   *  reappears and no other mic was picked since. Cleared on any explicit pick. */
  lostMicId: string | null;
  camId?: string;
  mics: DeviceOpt[];
  cams: DeviceOpt[];
  set: (p: Partial<LiveState>) => void;
  termAppend: (terminalId: string, chunk: string, truncated?: boolean) => void;
  termExit: (terminalId: string, exitCode: number | null) => void;
  // Answer the pending permission ask — installed by useLiveSession while a
  // session is live, so the inline card buttons and the overlay share one path.
  answerPermission?: (optionId: string) => void;
  // Answer the pending elicitation (form submit / Done / Cancel) — installed
  // by useLiveSession while a session is live.
  answerElicitation?: (action: "accept" | "decline" | "cancel", content?: Record<string, unknown>) => void;
  // Cut the reply under way so a queued typed message goes now, as speaking
  // over it would. Installed by useLiveSession while a session is live.
  interruptReply?: () => void;
  /** End the live call now, synchronously (the store flips inactive before
   *  returning). Installed by useLiveSession while a session is mounted, so
   *  a control outside the dock — New Call mid-call — can hang up FIRST and
   *  switch/dial after, instead of racing the dock's unmount teardown. */
  hangUp?: () => void;
}

interface TermBuf { output: string; truncated: boolean; exitCode?: number | null }
const TERM_CLIENT_CAP = 128 * 1024; // per-terminal tail cap — matches the persisted snapshot

// One live session at a time (single-user target). ponytail: global store, not
// keyed by chatId — add keying if multi-session live is ever needed.
export const useLiveStore = create<LiveState>((set) => ({
  active: false,
  filesOpen: false,
  phase: "off",
  mood: null,
  modelsDownloaded: false,
  downloading: false,
  downloadPct: 0,
  downloadLoaded: 0,
  downloadTotal: 0,
  downloadModels: [],
  muted: false,
  talk: { mode: "handsFree", keys: [] },
  cameraOn: false,
  screenOn: false,
  blurBg: false,
  screenStream: null,
  cameraStream: null,
  userCaption: "",
  userPartial: false,
  agentCaption: "",
  agentCaptionAt: [],
  agentCaptionStart: 0,
  agentCaptionMs: 0,
  toolStatus: "",
  holdUntil: null,
  pttActive: false,
  warming: false,
  boundAgent: null,
  boundCwd: "",
  agentMeta: null,
  agentConnecting: false,
  permission: null,
  cast: [],
  castEnabled: false,
  participants: ["alice"],
  activeSpeaker: "alice",
  displayName: "",
  assistantName: "Alice",
  todos: [],
  usage: null,
  terminals: {},
  elicitation: null,
  typedQueue: [],
  screenPickerOpen: false,
  sharedSourceId: null,
  textOnly: false,
  browserVoice: true,
  mics: [],
  cams: [],
  lostMicId: null,
  set: (p) => {
    const clears: Partial<LiveState> = {};
    if ("error" in p && !("errorCode" in p)) clears.errorCode = undefined;
    if ("error" in p && !("errorReload" in p)) clears.errorReload = undefined;
    return set(Object.keys(clears).length ? { ...clears, ...p } : p);
  },
  termAppend: (terminalId, chunk, truncated) =>
    set((s) => {
      const t = s.terminals[terminalId] ?? { output: "", truncated: false };
      let output = t.output + chunk;
      let clipped = t.truncated || !!truncated;
      if (output.length > TERM_CLIENT_CAP) { output = output.slice(-TERM_CLIENT_CAP); clipped = true; }
      return { terminals: { ...s.terminals, [terminalId]: { ...t, output, truncated: clipped } } };
    }),
  termExit: (terminalId, exitCode) =>
    set((s) => ({ terminals: { ...s.terminals, [terminalId]: { ...(s.terminals[terminalId] ?? { output: "", truncated: false }), exitCode } } })),
  setBlurBg: (v: boolean) => set({ blurBg: v }),
}));

