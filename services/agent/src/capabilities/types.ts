import type { FlowContentWire, FlowContextWire, SseEvent } from "@companion/shared";
import type { DevicePort } from "./device.js";
import type { ComputerPort } from "../computer/helper.js";
import type { ElicitationAnswer, ElicitationAsk } from "../agents/index.js";
import type { ToolGroupId } from "./groups.js";
import type { ResolvedLive } from "../providers.js";

// One tool shape for every surface. Chat's loop, Flow's loop and the MCP server
// a coding agent reaches all run the same `Tool` through the same dispatch.

/** A turn's UI events: tool chips, the checklist. */
export type Emit = (e: SseEvent) => Promise<void> | void;

export type TextPart = Extract<FlowContentWire, { type: "text" }>;
export type ImagePart = Extract<FlowContentWire, { type: "image" }>;

/** What the app in front is and what is selected in it. The wire schema is the source of truth. */
export type FlowContext = FlowContextWire;

export interface ToolResult<D = unknown> {
  /** Bounded, model-facing. */
  content: (TextPart | ImagePart)[];
  /** What the call left on screen (an element tree, a picture), stale by the
   *  next action. Our own loops never store it: only the newest rides on the
   *  next request, after the cached prefix. Everyone else (the UI, the session
   *  file, MCP) reads it as more content, after `content`. */
  state?: (TextPart | ImagePart)[];
  /** Rich, UI-facing. Same return value, no second channel. */
  details: D;
  /** The tool believes the turn is finished. A batch ends the run only if every call agrees. */
  terminate?: boolean;
}

/**
 * Forward-only text insertion into whatever app the user is in.
 *
 * `commit` takes the WHOLE text known so far, not a chunk, and inserts only
 * what has not been inserted yet for this call id. Text that diverges from what
 * was already committed is dropped: the model does not get to rewrite words
 * already sitting in the user's document. Must not throw.
 */
export interface InsertionSink {
  commit(id: string, text: string): Promise<void>;
  end(id: string): Promise<void>;
  /**
   * End a call whose tool never ran. What it already typed becomes the baseline
   * for the next call, so the model's retry under a fresh id continues the
   * user's document instead of typing the same sentence a second time.
   */
  abandon(id: string): Promise<void>;
  /** How much of this call's text has already reached the user's app. */
  committed(id: string): string;
}

/** Reads and writes the system clipboard. Implementations must not throw for an empty clipboard. */
export interface ClipboardPort {
  read(): Promise<string>;
  /** Resolves to how it went, in a sentence, where the platform says. */
  write(text: string): Promise<string | void>;
}

/**
 * Captures the free metadata around a turn. Must not throw: return null instead.
 */
export interface ContextProvider {
  capture(signal: AbortSignal): Promise<FlowContext | null>;
}

/** A live visual source. Both can be on at once. */
export type LiveSource = "camera" | "screen";

/**
 * The camera and/or screen a call is sharing live. `showing()` stays for a
 * single-source view; `sources()` is the full set a turn must see.
 */
interface LiveShare {
  showing(): LiveSource | null;
  /** Every source currently shared — camera and screen can both be on. Optional
   *  so a minimal test share (or Flow) stays a valid Session. */
  sources?(): LiveSource[];
  /** One fresh frame from `source`, or from `showing()` when omitted. */
  frame(source?: LiveSource): Promise<{ data: string; mime: string } | null>;
}

/**
 * A live call's roster, where a tool may invite the cast. Only a call has
 * one: chat, Flow and worker sessions leave it absent, so roster tools are
 * offered only where there is a call to change.
 */
export interface CallRoster {
  /** The cast the model may invite from (bodies stay server-side). */
  cast(): { id: string; name: string; desk: string; description: string }[];
  /** Who hosts this call: the active line's operator, Alice by default. */
  hostId(): string;
  /** The coding agent bound to this call, if any: it answers as itself, not as
   *  a guest, so tools that divert a guest's writes keep the owner's own store. */
  boundId?: () => string | null;
  cast(): { id: string; name: string; desk: string; description: string }[];
  /** Who is on the call right now, host first. */
  participants(): string[];
  /** The active line's display name ("Jeff's Inception Free"), absent off calls. */
  lineName?: () => string;
  /** Replace the roster (unknown ids dropped, host always leads) and push it
   *  to the app, so the chips update without a reload. */
  set(ids: string[]): void;
}

/**
 * What one session can reach. A tool is offered only where what it needs is
 * here, so one registry serves a call and Flow, whichever brain drives them.
 */
export interface Session {
  /** The app in front, captured once a turn. */
  foreground?: ContextProvider;
  /** Typing at the user's cursor, in whatever app they are in. */
  insert?: InsertionSink;
  clipboard?: ClipboardPort;
  /** Perception and control of the machine, through the ol-input addon. */
  device?: DevicePort;
  /** The computer-use helper, where it runs. Supersedes ol-input's pointer, keyboard and screenshot tools. */
  computer?: ComputerPort;
  /** Hands-free Dictate on or off, on the desktop's orb. Resolves to how it went, in a sentence. */
  dictate?: (on: boolean) => Promise<string>;
  /** Opening a page in the default browser, for a session without the device. */
  openUrl?: (url: string) => Promise<string>;
  share?: LiveShare;
  /** The project folder. Read per call, because the user can change it mid-session. */
  workspace?: () => string;
  /** Where the file tools may reach, when wider than the workspace: Flow's is the user's home.
   *  A relative path still starts in the workspace. Omitted: the workspace itself. */
  fence?: () => string;
  emit?: Emit;
  /** Ask the person something a tool's server needs mid-call: a page to visit or a form. */
  elicit?: (req: ElicitationAsk) => Promise<ElicitationAnswer>;
  /** Draw marks on the person's screen (the desktop app's overlay). Omitted
   *  where nothing can show it: a browser page has no screen of its own. A
   *  mark with `clear` takes them all down. */
  annotate?: (marks: OverlayMark[]) => Promise<string>;
  /** How fast this session acts, and where a spoken "go faster" changes it. */
  pace?: PacePort;
  /** A task that repeats on this machine while Flow is open (a clock's
   *  seconds hand). Omitted where nothing can keep one running. */
  liveTask?: LiveTaskPort;
  /** The screen as it streams in while Flow is open, newest first. Omitted
   *  when nothing streams: then every look captures on demand, as before. */
  stream?: StreamSource;
  /** The call's roster, where a tool may invite the cast. Present on calls only. */
  callRoster?: CallRoster;
  /** Whose data a tool reads and writes (chats, memory). Omitted: the machine owner. */
  owner?: string;
  /** The character holding the floor this turn (host id when she does). Lets a
   *  guest write to their own memory instead of the owner's. */
  speakerId?: string;
  /** Where this turn's words came from, set fresh every turn before the model
   *  runs: spoken aloud, typed in the composer, pasted material, or overheard
   *  audio (another voice / background, not the owner). Tools that write down
   *  what the user said (notably `remember`) refuse pasted/overheard turns. */
  provenance?: "spoken" | "typed" | "pasted" | "overheard";
  /** The brain answering this turn, when the session runs one: a tool doing its
   *  own model work (the web worker behind `delegate`) uses it instead of the
   *  configured default, so a call's line really serves the whole call.
   *  Omitted where nothing can say, and then the tool falls back. */
  brain?: () => ResolvedLive | null;
}

export interface ToolCtx extends Session {
  signal: AbortSignal;
  /** The metadata captured for this turn, or null when nothing could be read. */
  context: FlowContext | null;
  /** The call id the model used, so a tool can address its own insertion stream. */
  callId: string;
}

/** How fast Flow acts, read per action so a mid-session change applies at once. */
export type Pace = "default" | "fastest";
export interface PacePort {
  get(): Pace;
  set(pace: Pace): void;
}

/** A recurring task the session keeps running: every `everyMs` it hands the
 *  model a fresh look with `instruction`, until stopped, Flow closes, or it
 *  runs out. */
export interface LiveTaskPort {
  start(task: { everyMs: number; instruction: string; minutes?: number }): string;
  stop(): string;
  running(): { everyMs: number; instruction: string; endsAt: number } | null;
}

/** One picture that arrived over the live screen stream: the image as the
 *  model takes it (base64), and the geometry a point in it converts back with. */
export interface StreamFrame {
  at: number;
  data: string;
  mime: string;
  shot: { originX: number; originY: number; scale: number; width: number; height: number };
  displayId?: number;
}

/** The newest streamed picture, if one is recent enough. `since` drops a frame
 *  taken before an action, so the screen shown after it really is after it. */
export interface StreamSource {
  latest(maxAgeMs?: number, since?: number): StreamFrame | null;
}

/** A mark drawn over the screen, in desktop coordinates. `ring` circles a spot,
 *  `label` writes a short caption above it (a name over a head), `text` writes
 *  at it, `score` writes a big number, `arrow` runs from the point to `to`,
 *  `rect` outlines a box of `w` by `h`. */
export interface OverlayMark {
  kind?: "ring" | "label" | "text" | "score" | "arrow" | "rect";
  x: number;
  y: number;
  to_x?: number;
  to_y?: number;
  w?: number;
  h?: number;
  text?: string;
  color?: "success" | "danger" | "info" | "ink";
  /** How long it stays, in ms. Cleared on its own. */
  ms?: number;
  /** Take every mark down instead of drawing. */
  clear?: boolean;
}

export interface Tool<P = any, D = any> {
  name: string;
  description: string;
  /** JSON Schema. One object goes to the provider, to disk and over MCP unchanged. */
  parameters: Record<string, unknown>;
  /** Lines contributed to the system prompt when this tool is available. */
  promptGuidelines?: string[];
  /** It only reads. Said over MCP, so Codex runs it without asking first. */
  readOnly?: boolean;
  /** It changes something the user may want to stop first. Finishes the
   *  sentence "Imperial Daily wants to …" for a policy that asks per action. */
  confirm?: (args: P, ctx?: ToolCtx) => string;
  /** What about this call cannot be taken back, or null. Flow, which asks once
   *  for everything, asks again when this names something (sending, paying,
   *  deleting). Finishes the sentence "Before I do that: …". */
  consequential?: (args: P, ctx?: ToolCtx) => string | null;
  /** Cheap checks dispatch runs before asking for approval, so nobody is asked
   *  to approve a call that would fail anyway. Throws to refuse, as `execute` does. */
  precheck?: (args: P, ctx: ToolCtx) => Promise<void> | void;
  /** Whether a session can run it at all. Omitted: every session. */
  available?: (s: Session) => boolean;
  /** The built-in group Settings switches it with. Omitted: not switched as a group (connectors, skills). */
  group?: ToolGroupId;
  /** The connector it comes from, by name. Such a tool may be held back and found on demand. */
  connector?: string;
  execute(args: P, ctx: ToolCtx): Promise<ToolResult<D>>;
}

/** May this call run? Must not throw; a throw is treated as a block. */
export type Approve = (
  req: { tool: Tool; args: unknown; ctx?: ToolCtx },
  signal: AbortSignal,
) => Promise<{ block: true; reason: string } | { block?: false }>;
