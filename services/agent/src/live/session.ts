import { randomUUID } from "node:crypto";
import type { WebSocket } from "ws";
import type { SseEvent, MessageBlock, LiveServerMsg } from "@companion/shared";
import { LIVE_TAG, liveClientMsgSchema, agentLabel, classifyError, cleanDisplayName, isAgentId, lineById, resolveAgentModel, startReasonOf, toolSummary, withReplyLanguage, type AgentMetaWire, type LanguageCode } from "@companion/shared";
import { createChat, addMessage, updateMessageContent, listMessages, renameChat, getSetting, setSetting, setChatContext, deleteChatsBefore, chatOwner, turnsLeft, spendTurn, LOCAL_OWNER, noteChatModel } from "@companion/db";
import { historyKeep, KEEP_MS } from "@companion/flow-store/shared";
import type { Message } from "@companion/harness";
import type { Approve, Emit, LiveSource, OverlayMark, Session, Tool } from "../capabilities/types.js";
import { registry } from "../capabilities/registry.js";
import { CHAT } from "../capabilities/profiles.js";
import { NOT_APPROVED } from "../capabilities/approval.js";
import { alwaysAllowDefault, broadestAllow, loadAlwaysAllowed, rememberAlwaysAllowed } from "./always-allow.js";
import { rememberShare, shareIntent, shareSources as globalShareSources } from "./share-state.js";
import { offerOf, ToolSet } from "../capabilities/dispatch.js";
import { bridgedDevice, DEVICE_TIMEOUT_MS } from "../capabilities/device.js";
import { computer } from "../computer/helper.js";
import { MCP_SERVER_NAME, serveMcp } from "../capabilities/mcp.js";
import { slashSkill } from "../skills/tools.js";
import { finalizeToolBlocks, foldBlock, newFoldCtx, type FoldCtx } from "../block-emit.js";
import { LiveTurnRunner } from "./turn-runner.js";
import { addressedAgent, addressedGuest, boundCastNote, boundPersonaNote, HOST_ID, mentionedSpeaker, newcomerGreeting, servedCard } from "../characters/participants.js";
import { characterById, characterCards, charactersEnabled, hasOwnBrain, isAgentCard, isInviteableCard, type CharacterCard } from "../characters/catalog.js";
import { assistantName } from "../prompt.js";
import { folderFor, mirrorExchange, ensureVaultDirs } from "../characters/vault.js";
import { looksPasted, rememberedName } from "../memory/notes.js";
import { echoGate } from "./nativeSay.js";
import { isContinuation } from "./reaction.js";
import { callArgsKey, FILE_TOOLS, fileLinkOf } from "./file-links.js";
import { isExistingDir, resolveWorkspaceRoot } from "./workspace.js";
import { isHostedProfile } from "../capabilities/groups.js";
import { discoverLocalModel } from "./localFallback.js";
import { narrationEnabled, wrapEmitWithNarration, createCommentaryGate } from "./narrator.js";
import { hostedBy } from "../agents/mcp-config.js";
import { isClosedPipe } from "../agents/acp-agent.js";
import { createBoundAgent, setBoundAgent, boundAgent, agentCwd, PERMISSION_CANCELLED, type Agent, type AgentId, type ElicitationAnswer, type ElicitationAsk, type PermissionAskOption, type ReplayMessage } from "../agents/index.js";
import { emitFact, type AgentFactProps } from "../telemetry/emit.js";
import { askOutcome, brainOf, modelFact, permissionFact, toolTally, reportReply, reportTurnError, TurnTimer, type Brain as BrainIdent, type PermissionOutcome } from "../telemetry/facts.js";
import { callLines, characterVoiceFor, cliAgentOnlyLineFor, defaultLineId, resolveLive, resolveLivePick } from "../providers.js";
import { log } from "../log.js";
import { cancelledText, sentAside } from "../turn.js";
import { REASONING_OPEN } from "../memory/recall.js";
import { hearReminders, liveSockets, type ReminderMsg } from "../reminders/fire.js";
import { CAMERA_INVITE_MAX_MS, CAMERA_INVITE_MIN_MS, CAMERA_INVITE_PROMPT, CAMERA_INVITE_RETRY_MS, CAMERA_INVITE_WARM_TURNS, IDLE_MS, PROACTIVE_COOLDOWN_MS, PROACTIVE_PROMPT, frameKeyOf, proactiveEnabled, shouldInviteCamera, shouldSpeakProactively } from "./proactive.js";
import { capWatchComment, sameWatchRemark, stripQuietMarker, watchTurnPrompt } from "./watchTogether.js";

type Frame = { data: string; mime: string; phash?: string; motion?: boolean };
type TurnFrame = Frame & { source: "camera" | "screen" | "attachment" };
const HISTORY_TURNS = 20; // recent messages to rehydrate on reconnect
/** How long a short fragment still reads as the tail of the line before it
 *  ("…the price of Bitcoin?" → "today."). Long after that it is a new question. */
const CONTINUATION_WINDOW_MS = 120_000;
const BRIDGE_TIMEOUT_MS = 5_000;
/** Tools whose work shows on its own: the worker's searches, and the checklist. */
const OWN_UI = new Set(["delegate", "update_todos"]);
/** Kinds given, so a no is counted as one and the client maps a spoken answer. */
const ALLOW_OR_DENY: PermissionAskOption[] = [
  { id: "allow", label: "Allow", kind: "allow_once" },
  { id: "allow_always", label: "Always allow", kind: "allow_always" },
  { id: "deny", label: "Deny", kind: "reject_once" },
];

// Some providers (e.g. MiniMax) leak control-token fragments like "[e[" into the
// text stream. Scrub ONLY those bracket-pair fragments — NOT every bracket: coding
// agents legitimately say things like `arr[0]`, and blanket-stripping brackets
// corrupted saved transcripts (`arr 0`). The live client strips the same noise for
// display/TTS.
function scrubControlTokens(blocks: MessageBlock[]): void {
  for (const b of blocks) {
    if (b.type === "text") b.text = b.text.replace(/[[\]][a-z0-9~!]{0,3}[[\]]/gi, " ").replace(/[ \t]{2,}/g, " ");
  }
}

// Strip Imperial Daily's OWN injected context out of a replayed user message so a resumed
// transcript reads as what the user actually said — not the voice/vision preamble,
// the "[Context — earlier…]" recap, or the "[The user is sharing…]" frame note. Each
// is a single `[…]` block with no internal `]`, so we match its opening marker and
// cut to the block's close — wherever it sits, and robust even if an agent's replay
// collapses the blank lines between blocks (a paragraph split would then over-strip).
const OPENLIVE_INJECTED = /\[(You're being used through Imperial Daily|How the user wants you to behave|Context \u2014 earlier in this voice conversation|The user is sharing their|A vision model is looking at the user's|Always reply in|The user cut you off|The user cancelled|This was first taken for the user talking)[^\]]*\]/g;
export function stripInjectedContext(blocks: MessageBlock[]): MessageBlock[] {
  return blocks
    .map((b) => (b.type === "text"
      ? { ...b, text: b.text.replace(OPENLIVE_INJECTED, "").replace(/\n{3,}/g, "\n\n").trim() }
      : b))
    .filter((b) => b.type !== "text" || b.text.length > 0);
}

// Replace the assistant's spoken text in `blocks` with exactly what the client
// says was voiced on a barge-in (live replies are plain text — a clean swap).
function truncateSpokenText(blocks: MessageBlock[], spoken: string): void {
  const s = spoken.trim();
  let placed = false;
  for (const b of blocks) {
    if (b.type !== "text") continue;
    if (!placed) { b.text = s; placed = true; } else b.text = "";
  }
  if (!placed && s) blocks.unshift({ type: "text", text: s });
}

/** The agent reports its use of the call's own tools as tool calls of its own.
 *  Dropped, so they show as the built-in brain's do and not twice; their ids
 *  are kept in `hidden`. */
function hideHosted(emit: Emit, hidden: Set<string>): Emit {
  return (e) => {
    if (e.type === "acp_tool_call" && hostedBy(e.call.title, MCP_SERVER_NAME)) hidden.add(e.call.id);
    const id = e.type === "acp_tool_call" ? e.call.id : e.type === "acp_tool_update" ? e.delta.id : "";
    return id && hidden.has(id) ? undefined : emit(e);
  };
}

// One live call — THIN. The browser runs the whole voice stack (VAD, STT, turn
// detection, TTS) on-device; this server only receives the final user text + the
// freshest camera frame, runs the LLM turn, streams reply text back, and PERSISTS
// the conversation.
/** Who is calling: the web proxy's verified session (owner-scoped chats +
 *  memory, visitor tool set for anon), or the machine owner for direct
 *  callers (desktop, dev). Set from the x-openlive-owner/kind/name headers. */
export interface CallerIdentity {
  id: string;
  name: string;
  kind: "local" | "anon" | "google";
}

export class LiveSession {
  private runner: LiveTurnRunner;
  private toolSession: Session;
  // When bound, a coding agent (Claude Code / Codex / Cursor) is the brain instead
  // of the provider loop. `agentReady` resolves once the ACP handshake completes.
  private agent: Agent | null = null;
  private boundId: AgentId | null = null;
  private boundCwd = ""; // the agent's project folder for this conversation (rebuild on change)
  private boundHealed = false; // the last bind replaced a folder that no longer exists; echoed once so the client can say so
  private lastMeta: AgentMetaWire | null = null; // last agent_meta sent — re-sent on a same-bind rebind
  private elicitPending = new Map<string, (a: ElicitationAnswer) => void>(); // by reqId
  private elicitById = new Map<string, (a: ElicitationAnswer) => void>();    // by agent elicitationId (URL completion)
  private lastBind: Promise<void> = Promise.resolve(); // most recent applyBind, awaited by start()
  private agentReady: Promise<void> | null = null;
  private agentAc: AbortController | null = null;
  private permPending = new Map<string, (optionId: string, outcome?: PermissionOutcome) => void>(); // agent permission asks awaiting the user
  private agentStartMs = 0; // what the bound agent took to start; 0 without one
  /** Repeated-failure fallback: consecutive turns failing with the same
   *  error signature. At 3 strikes the call drops to a local model (see
   *  noteTurnFailure) instead of leaving the owner repeating themselves. */
  private failSig = "";
  private failStreak = 0;
  private fallbackApplied = false;
  // How the agent's session came up. It is known in the lobby, before the call's
  // record opens, so each turn's fact carries it in.
  private resumed: AgentFactProps<"call">["resumed"];
  private warmAc: AbortController | null = null; // aborts the cache-warm request on teardown
  private ac: AbortController | null = null;
  private turnActive = false;
  // A watch-together decision stays invisible when it chooses [quiet]: defer its
  // speaker announcement until we know it will actually say something.
  private deferringSpeaker = false;
  private deferredSpeaker: string | null = null;
  // The last watch comment actually spoken: the next one repeating it is dropped.
  private lastWatchRemark = "";
  // A guest brought onto the call mid-turn, waiting on one greeting line in
  // their own voice once the floor is free — the moment that makes it a
  // real three-way call. With a timestamp: a floor that never frees drops
  // it after two minutes instead of greeting the room out of nowhere.
  private greetNewcomer: { id: string; at: number } | null = null;
  /** The visitor's chosen name on the website, when they renamed themselves. */
  private visitorName: string | null = null;
  // The agent's ids for its calls to the call's own tools in a stopped turn:
  // refused should one land late, in the next turn.
  private deadHosted = new Set<string>();
  // An utterance (with its frames) that arrived mid-turn (barge-in), drained when the
  // current turn settles. Frames are queued too so a barge-in with the camera on
  // doesn't lose what the user was showing.
  private queued: { text: string; frames: TurnFrame[]; lang?: LanguageCode; turn?: number; wordsAt?: number[]; speaker?: string; aside?: boolean; typed?: boolean; pasted?: boolean; ownAudioEndedAt?: number; watchHeld?: boolean; watchPlayed?: boolean } | null = null;
  /** What she last actually said (spoken text of the previous turn) —
   *  the echo gate compares short transcripts against it. */
  private lastSpoken = "";
  /** Display name of whoever answers the running turn (set by the runner's
   *  speaker pick; the host's current name for a solo call). Stamped onto
   *  the persisted reply so the transcript survives reloads with names. */
  private turnSpeakerName = "";
  /** A cast member's routed reply, waiting to be told to the bound agent on
   *  its next turn (its ACP context never sees the built-in brain's turns). */
  private pendingCastReply: { name: string; text: string } | null = null;
  /** The last full line the person asked this call, for a short continuation
   *  ("today.") that belongs to it. The built-in runner folds continuations
   *  into its own history; a bound coding agent never does, so the call keeps
   *  the line here for its turns. */
  private lastAsk: { text: string; at: number } | null = null;
  private bargeSpoken: string | null = null; // on barge-in, the text the client actually SPOKE
  private cutSaved: Promise<unknown> = Promise.resolve(); // the last cut written for a coding agent
  // The client's number for the utterance the running turn answers, echoed on its
  // events.
  private replyTurn: number | undefined;
  // The last saved reply, while the client may still be voicing it: a model streams
  // its text far faster than speech, so most barge-ins land after the turn is over.
  private lastReply: { id: string; blocks: MessageBlock[]; byRunner: boolean } | null = null;
  private startup: Promise<void> = Promise.resolve();
  /** Whole-computer mode (default; ALICE_FULL_COMPUTER=0 opts out): fence at
   *  /, working folder is the default start — for bound agents too. */
  private readonly wholeComputer = !["0", "false"].includes(process.env.ALICE_FULL_COMPUTER?.trim().toLowerCase() ?? "");
  private bindEpoch = 0;                      // guards applyBind against re-entrant/overlapping binds
  private bindTarget: AgentId | null = null;  // the agent a bind in flight is aiming for (set_line must not restart it)
  /** Whether this bind has applied the agent card's own model (Codex on
   *  Luna). Reset per bind; applied once the agent is up and knows its list. */
  private agentModelApplied = false;
  private expectReplay = false;               // this chat was empty when a resume began → persist recovered turns
  private frameChain: Promise<unknown> = Promise.resolve(); // serialize concurrent `look` frame grabs
  private cameraOn = false;
  private screenOn = false;
  private titled = false;                  // rename the chat from the first user turn
  private closed = false;
  // Proactive presence: an idle timer that may offer one short remark about a
  // changed shared view. Off unless Settings > Voice turns it on.
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private lastProactiveAt = 0;
  private lastFrameKey = "";
  // The camera invite: one timer, one try (plus one retry), once per call.
  private readonly openedAt = Date.now();
  private userTurns = 0;                   // the person's own turns, for "warm"
  private cameraInvited = false;           // fired this call → never again
  private cameraRetried = false;           // the one retry is spent
  private cameraTimer: ReturnType<typeof setTimeout> | null = null;

  // `look` tool ↔ client hi-res frame handshake.
  private lookPending: { reqId: string; resolve: (f: Frame | null) => void } | null = null;
  private awaitingLookFrame = false;
  // OS bridge (clipboard / open_url / the device) ↔ client handshake. The client
  // runs the action via Electron and replies; on the web it replies "not available".
  private bridgePending = new Map<string, (out: string) => void>();
  // The call's tools, served to a coding agent over MCP: the same set the
  // built-in brain runs, so one implementation answers both.
  private tools: ToolSet;
  private approve: Approve;
  private mcp: ReturnType<typeof serveMcp> | null = null;
  /** The running turn's emit, so a tool shows its chip in that turn. */
  private toolEmit: Emit = () => {};
  /** File links already surfaced this turn (one visible link per file). */
  private turnFileUrls = new Set<string>();
  /** File-tool results already produced this turn, by tool+arguments: an
   *  identical retry returns the first result without writing another file. */
  private turnFileCalls = new Map<string, unknown>();
  /** A timer or reminder that went off, for the client to show and say. */
  private readonly hear = (m: ReminderMsg) => this.send(m);

  /** `device`: the client is the desktop app, which can reach the ol-input addon. */
  constructor(private ws: WebSocket, private chatId: string, private lang?: LanguageCode, device = false, readonly identity: CallerIdentity = { id: LOCAL_OWNER, name: "Owner", kind: "local" }, modelPick?: { providerId?: string; model?: string; effort?: string }) {
    // What the call can reach. The client answers every bridge op; the camera
    // frame for the device comes from the share the call already holds.
    // Whole-computer mode is the DEFAULT (ALICE_FULL_COMPUTER=0 opts out;
    // the Desktop launcher sets =1): fence at /, and with no folder picked
    // the workspace is the visible working folder (~/Documents/Alice by
    // default, changeable in Settings), while relatives naming a home folder
    // ("Desktop/Pong") still resolve from home and absolute paths anywhere
    // work. Picking a folder moves the relative start point; the fence stays /.
    const wholeComputer = this.wholeComputer;
    // A folder-scoped character (Nelson Mandela) reaches only its own folder;
    // every other character keeps the call's workspace and computer fence.
    const scopedFolder = () => folderFor(this.toolSession?.speakerId);
    this.toolSession = {
      owner: this.identity.id,
      clipboard: { read: () => this.bridge("clipboard_read"), write: (text) => this.bridge("clipboard_write", text) },
      // The desktop app's overlay draws marks where she points; a browser
      // page has no screen of its own, so the tool says so instead.
      ...(device && { annotate: (marks: OverlayMark[]) => this.bridge("annotate", JSON.stringify(marks)) }),
      openUrl: (url) => this.bridge("open_url", url),
      share: {
        showing: () => globalShareSources()[0] ?? null,
        sources: () => globalShareSources(),
        frame: (source) => this.requestFrame(source),
      },
      // Read live, so the file tools track a folder change mid-call (or a
      // change of speaker to the folder-scoped character).
      workspace: () => scopedFolder() ?? (this.boundCwd || (wholeComputer ? resolveWorkspaceRoot() : "")),
      fence: () => scopedFolder() ?? (wholeComputer ? "/" : (this.boundCwd || "")),
      emit: (e) => this.toolEmit(e),
      elicit: (req) => this.askElicitation(req),
      // The brain answering this turn, for tools that run their own model work
      // (the web worker behind `delegate`) instead of the settings default.
      brain: () => this.runner.currentBrain(),
      // The call's roster, where the bring_character tool invites the cast.
      // set() keeps the turn loop as the single source of truth and pushes
      // the new roster to the app, so her word and the chips agree at once.
      callRoster: {
        // Inviteable characters only: guests, plus an agent character with
        // a brain of its own — except the agent bound right now, which
        // holds the floor itself and is never also invited.
        cast: () => characterCards().filter((c) => isInviteableCard(c) && c.id !== this.boundId).map((c) => ({ id: c.id, name: c.name, desk: c.desk, description: c.description })),
        hostId: () => this.runner.host(),
        boundId: () => this.boundId,
        participants: () => this.runner.participantIds(),
        lineName: () => this.runner.lineName(),
        set: (ids) => {
          const before = new Set(this.runner.participantIds());
          this.runner.setParticipants(ids);
          if (!this.closed) this.send({ t: "participants_changed", ids: this.runner.participantIds() });
          this.noteNewcomer(before);
        },
        // No floor check here: a bound coding agent may change the roster
        // too. noteNewcomer holds the greeting while the agent has the
        // floor, so nobody is greeted over its turn.
      },
      ...(device && { device: bridgedDevice((arg) => this.bridge("flow_device", arg, DEVICE_TIMEOUT_MS), async () => (globalShareSources().includes("camera") ? this.requestFrame("camera") : null)) }),
      ...(device && computer.available() && { computer }),
    };
    this.tools = this.callTools();
    this.approve = (() => {
      // "Always allow" is remembered permanently (settings), not for this
      // call only: a yes the owner gave on Monday is still hers on Tuesday.
      // Seeded from disk here; new always-allows are written back at once.
      const alwaysAllowed = loadAlwaysAllowed();
      return async ({ tool, args, ctx }, signal) => {
        if (!tool.confirm) return {};
        // The owner's standing default: always-allow set in Settings means
        // her own tools never ask. Read live, so it applies mid-call too.
        if (alwaysAllowDefault()) return {};
        if (alwaysAllowed.has(tool.name)) return {};
        if (signal.aborted) return { block: true, reason: "cancelled" };
        const id = await this.askPermission(`Imperial Daily wants to ${tool.confirm(args, ctx)}. Allow it?`, ALLOW_OR_DENY);
        if (id === "allow") return {};
        if (id === "allow_always") {
          alwaysAllowed.add(tool.name);
          void rememberAlwaysAllowed(tool.name).catch(() => { /* disk is best effort */ });
          return {};
        }
        return { block: true, reason: NOT_APPROVED };
      };
    })();
    this.runner = new LiveTurnRunner(this.tools, this.toolSession, {
      approve: this.approve,
      tally: toolTally("call"),
      chatId,
      owner: this.identity.id,
      onSpeaker: (id) => this.announceSpeaker(id),
    });
    // A bot run's own inference pick, for this session only: it never rewrites
    // the saved default the person sees in Settings.
    if (modelPick?.providerId && modelPick.model) {
      const pick = resolveLivePick(modelPick.providerId, modelPick.model, modelPick.effort ?? "auto");
      if (pick) this.runner.setModelOverride(pick);
    }

    ws.on("message", (data: Buffer, isBinary: boolean) => {
      if (isBinary) this.onBinary(data);
      else this.onText(data.toString()).catch((e) => log.error("live", "text:", e));
    });
    ws.on("close", (code, reason) => this.dispose(`socket close ${code}${reason?.length ? ` ${reason.toString()}` : ""}`));
    ws.on("error", (e) => { log.error("live", "socket error:", e); this.dispose("socket error"); });
    this.armCameraInvite();
    hearReminders(this.hear);
    // The call's line, announced once so the chip and the lead agree from the
    // first frame: every character is served by it.
    const line = lineById(callLines(), defaultLineId());
    this.runner.setLine(line.id);
    this.send({ t: "line_changed", lineId: line.id, name: line.name, operator: line.operator });
  }

  start(): Promise<void> { return (this.startup = this.boot()); }

  private async boot() {
    // The camera and screen belong to the computer, not to this socket. A new
    // session (after a reload or a chat switch) starts with the owner's current
    // share choice, so a bound agent isn't blind on its first turn.
    const intent = shareIntent();
    this.screenOn = intent.screen;
    this.cameraOn = intent.camera;
    // Persist the chat row + rehydrate recent history (so a reconnect mid-call
    // doesn't make the agent forget what was already said).
    if (this.chatId) {
      // Older chats go to what Settings > Chat keeps as a call starts, as well as
      // when History is read, so Keep nothing holds without History ever opening.
      const keep = historyKeep(getSetting("chatHistory"));
      if (keep !== "forever") await deleteChatsBefore(new Date(Date.now() - KEEP_MS[keep]).toISOString(), this.chatId, this.identity.id).catch((e) => log.warn("live", "prune chats:", e));
      // Unguessable ids fail closed: an existing chat owned by another
      // identity refuses instead of opening into someone else's call.
      // (A brand-new id has no owner yet — createChat stamps this one.)
      const priorOwner = chatOwner(this.chatId);
      if (priorOwner && priorOwner !== this.identity.id) throw new Error("not found");
      await createChat(this.chatId, "Live conversation", this.identity.id, resolveWorkspaceRoot());
      const prior = this.rehydrate();
      if (prior.length) this.runner.seed(prior);
    }
    // Resume a persisted bind — but ONLY if the client's own bind hasn't already
    // arrived. The client re-sends its choice the moment the socket opens, and on a
    // NEW chat that message can beat this restore: the restore then read stale/empty
    // DB state, superseded the client's bind via the epoch guard, and quietly
    // reversed it — agent + folder shown in the UI, nothing bound on the server.
    if (this.bindEpoch === 0) await this.applyBind(this.chatId ? boundAgent(this.chatId) : null);
    else await this.lastBind; // let the in-flight client bind finish deciding
    // A saved CLI-agent default line needs its own agent on open, never the
    // built-in runner's global model.
    await this.ensureLineAgent(lineById(callLines(), defaultLineId()));
    if (this.agent) return;
    // Warm the prompt cache + connection in the background so the first spoken turn
    // answers fast. Tell the client when it's done (drives the "Warming up…" spinner);
    // always signal ready, even on failure, so the indicator never sticks.
    this.warmAc = new AbortController();
    // A turn waiting on this start primes the cache itself; a warm-up would send it twice.
    void (this.turnActive ? Promise.resolve() : this.runner.warm(this.warmAc.signal, this.lang))
      .catch(() => {})
      .finally(() => { if (!this.closed) this.send({ t: "sse", event: { type: "status", text: "ready" } }); });
  }

  /** Stored messages → harness messages (text only — enough for continuity). */
  private rehydrate(): Message[] {
    let rows;
    try { rows = listMessages(this.chatId); } catch { return []; }
    const recent = rows.slice(-HISTORY_TURNS);
    const out: Message[] = [];
    for (const m of recent) {
      if (m.role !== "user" && m.role !== "assistant") continue;
      const text = m.content.filter((b) => b.type === "text").map((b) => (b as any).text).join("").trim();
      if (text) out.push({ role: m.role, text });
    }
    const asked = out.findLast((m) => m.role === "user");
    if (asked && this.pendingCut()?.cancelled) asked.text = cancelledText(asked.text);
    return out;
  }

  // ── inbound ───────────────────────────────────────────────────────────────
  private onBinary(buf: Buffer) {
    if (buf[0] !== LIVE_TAG.FRAME_IN) return;
    if (!this.awaitingLookFrame || !this.lookPending) return;
    const p = this.lookPending;
    this.lookPending = null; this.awaitingLookFrame = false;
    p.resolve({ data: Buffer.from(buf.subarray(1)).toString("base64"), mime: "image/jpeg" });
  }

  private async onText(str: string) {
    let msg;
    try { msg = liveClientMsgSchema.parse(JSON.parse(str)); } catch { return; }
    switch (msg.t) {
      case "user_text":
        this.disarmIdle();
        if (msg.frames?.length) this.lastFrameKey = frameKeyOf(msg.frames);
        // A permission/elicitation may be awaiting the user. A client showing it answers
        // it there, so a sentence landing here was said before the ask reached the
        // client, which then drops the ask as an older turn's: nobody can answer it. It
        // is refused, and the sentence is a turn like any other.
        this.cancelPendingPermissions();
        this.cancelPendingElicitations();
        return void this.runTurn(msg.text, msg.frames ?? [], msg.lang, msg.turn, msg.wordsAt, msg.speaker, msg.aside, msg.typed, msg.pasted ?? false, false, msg.ownAudioEndedAt, false, msg.watchHeld, msg.watchPlayed);
      case "watch_context":
        this.disarmIdle();
        if (msg.frames?.length) this.lastFrameKey = frameKeyOf(msg.frames);
        this.cancelPendingPermissions();
        this.cancelPendingElicitations();
        return void this.runTurn(watchTurnPrompt(msg.text, msg.sinceMs ?? 0, msg.reason ?? "subject", msg.hints), msg.frames ?? [], msg.lang, undefined, undefined, undefined, false, false, false, true, undefined, true);
      case "user_preview":
        if (!this.turnActive) this.runner.prefetch(msg.text);
        return;
      case "cancel":
        this.disarmIdle();
        emitFact("call", { interrupted: 1 });
        // A client showing an ask holds its barge-in, so a cancel means the ask never
        // reached it: the ask is refused along with the turn.
        if (this.turnActive) this.bargeSpoken = msg.spoken ?? "";
        else if (msg.spoken != null) this.cutSavedReply(msg.spoken);
        return this.interrupt();
      case "control":
        if (msg.action === "camera_on") { this.cameraOn = true; void rememberShare("camera", true); emitFact("call", { camera_used: true }); this.runner.onModalityChange("camera turned on"); this.armIdle(); }
        else if (msg.action === "camera_off") { this.cameraOn = false; void rememberShare("camera", false); this.runner.onModalityChange("camera turned off"); if (!this.screenOn && !this.cameraOn) this.disarmIdle(); }
        else if (msg.action === "screen_on") { this.screenOn = true; void rememberShare("screen", true); emitFact("call", { screen_used: true }); this.runner.onModalityChange("screen share turned on"); this.armIdle(); }
        else if (msg.action === "screen_off") { this.screenOn = false; void rememberShare("screen", false); this.runner.onModalityChange("screen share turned off"); if (!this.screenOn && !this.cameraOn) this.disarmIdle(); }
        else if (msg.action === "end") this.dispose();
        return;
      case "frame_response":
        if (this.lookPending?.reqId !== msg.reqId) return;
        if (msg.failed) { const p = this.lookPending; this.lookPending = null; this.awaitingLookFrame = false; p.resolve(null); }
        else this.awaitingLookFrame = true;
        return;
      case "tool_bridge_result": {
        const r = this.bridgePending.get(msg.reqId);
        if (r) { this.bridgePending.delete(msg.reqId); r(msg.output); }
        return;
      }
      case "bind": {
        if (typeof msg.displayName === "string" && msg.displayName.trim() && !/^Imperial Daily #\\d+$/i.test(msg.displayName.trim())) {
          this.visitorName = msg.displayName.trim().slice(0, 60);
        }
        if (this.identity.kind === "anon" && msg.agentId) {
          // Anonymous visitors hold no coding agents (machine access stays
          // with the owner): refuse here, where the bind would otherwise start.
          this.send({ t: "sse", event: { type: "error", message: "Coding agents are for the owner — talk to me instead, or sign in.", code: "agent_start_failed" }, turn: this.replyTurn });
          this.send({ t: "bound_state", agentId: null, cwd: this.boundCwd, agentActive: false });
          return;
        }
        return this.applyBind(msg.agentId, msg.cwd, msg.resumeSessionId);
      }
      case "permission_response": {
        this.permPending.get(msg.reqId)?.(msg.optionId); // settle() clears the map + notifies the client
        return;
      }
      case "elicitation_response": {
        this.elicitPending.get(msg.reqId)?.({ action: msg.action, content: msg.content as Record<string, unknown> | undefined });
        return;
      }
      case "set_model": { this.agent?.setModel?.(msg.modelId)?.catch((e) => log.error("live", "set_model:", e)); return; }
      case "set_mode": { this.agent?.setMode?.(msg.modeId)?.catch((e) => log.error("live", "set_mode:", e)); return; }
      case "set_option": { this.agent?.setOption?.(msg.optionId, msg.valueId)?.catch((e) => log.error("live", "set_option:", e)); return; }
      // Characters on the call, bound agent or not: the roster is real either
      // way — a guest brought on answers turns addressed to them via the
      // built-in runner (castRouteFor). Only the greeting waits for the host
      // brain to hold the floor (noteNewcomer stays silent while bound).
      // The call LINE: the inference channel every character on this call runs
      // on. The operator (the line's lead) is what the caller hears first.
      case "set_line": {
        const line = lineById(callLines(), msg.lineId);
        // A pending newcomer greeting belongs to the old line/roster; never
        // let it fire as the newly chosen host with a stale "Alice" target.
        this.greetNewcomer = null;
        this.runner.setLine(line.id);
        if (!this.closed) this.send({ t: "line_changed", lineId: line.id, name: line.name, operator: line.operator });
        // A CLI-agent line (SpaceX Free → Cursor, The Octocat Free → Copilot…)
        // runs on its coding agent: make sure it is the bound brain, never a
        // silent fall-through to the global default model (local Ollama).
        void this.ensureLineAgent(line);
        return;
      }
      case "set_participants": {
        // The app's Add button (or a tap on a chip) changes the roster the
        // same way her own tool does: a guest joining greets the room here too.
        const before = new Set(this.runner.participantIds());
        this.runner.setParticipants(msg.participants);
        if (this.noteNewcomer(before)) this.maybeGreetNewcomer();
        return;
      }
    }
  }

  /** Ask the client to run an OS action (clipboard / open_url / the device) and
   *  await its result. On non-desktop clients the reply is instant ("not available"). */
  private bridge(op: "clipboard_read" | "clipboard_write" | "open_url" | "flow_device" | "annotate", arg?: string, timeoutMs = BRIDGE_TIMEOUT_MS): Promise<string> {
    return new Promise((resolve) => {
      const reqId = randomUUID();
      const timer = setTimeout(() => {
        if (this.bridgePending.delete(reqId)) resolve("That action timed out.");
      }, timeoutMs);
      this.bridgePending.set(reqId, (out) => { clearTimeout(timer); resolve(out); });
      this.send({ t: "tool_bridge", reqId, op, arg, turn: this.replyTurn });
    });
  }

  // ── turn ────────────────────────────────────────────────────────────────
  private async runTurn(text: string, frames: TurnFrame[] = [], lang?: LanguageCode, turn?: number, wordsAt?: number[], speaker?: string, aside?: boolean, typed?: boolean, pasted = false, proactive = false, ownAudioEndedAt?: number, watch = false, watchHeld = false, watchPlayed = false) {
    if (!text.trim() || this.closed) return;
    // Speaker echo: her own voice off the speakers, heard back by the mic as
    // a short transcript ("yeah" → "bye") right after playback ended. The
    // Rust gate decides; control words and real content always pass.
    if (!typed && !proactive && echoGate(text, this.lastSpoken, Date.now(), ownAudioEndedAt ?? 0)) {
      log.warn("live", `dropped echo: ${JSON.stringify(text)}`);
      return;
    }
    // A new utterance during an in-flight turn (barge-in) must NOT be dropped:
    // queue it (append text, keep the freshest frames) and the finally below drains
    // it as one turn.
    if (this.turnActive) {
      const had = this.queued?.frames ?? [];
      const live = (fs: TurnFrame[]) => fs.filter((f) => f.source !== "attachment");
      const attached = (fs: TurnFrame[]) => fs.filter((f) => f.source === "attachment");
      this.queued = {
        text: this.queued ? `${this.queued.text} ${text}` : text,
        // The freshest live view, and every image the user attached along the way.
        frames: [...attached(had), ...attached(frames), ...(live(frames).length ? live(frames) : live(had))],
        lang,
        turn,
        // Two utterances' onsets count from two different starts: a joined turn keeps none.
        wordsAt: this.queued ? undefined : wordsAt,
        speaker: !this.queued || this.queued.speaker === speaker ? speaker : undefined,
        // A joined turn is mostly not what was sent on, so it is not flagged.
        aside: !this.queued && aside,
        typed: !this.queued && typed,
        pasted: !this.queued && pasted,
        ownAudioEndedAt: ownAudioEndedAt ?? this.queued?.ownAudioEndedAt,
        watchHeld: watchHeld || this.queued?.watchHeld,
        watchPlayed: watchPlayed || this.queued?.watchPlayed,
      };
      return;
    }
    this.turnActive = true;
    this.replyTurn = turn;
    this.lastReply = null;
    this.turnSpeakerName = "";
    if (!proactive) this.userTurns++;
    const ac = new AbortController();
    this.ac = ac;
    // A reconnect flushes a queued utterance right behind the bind: wait for the
    // history and the bound agent, or the turn is saved into the history it then
    // loads twice, and goes to the built-in brain instead of the agent.
    await this.startup.catch(() => {});

    let said = aside ? sentAside(text) : text;
    if (watchHeld) {
      said += "\n\n[The shared video is paused and HELD at the owner's request. Stay with the owner's discussion for as long as they want; do not resume the video and never say you are playing or resuming it. Resume only when the owner explicitly tells you to play.]";
    }
    if (watchPlayed) {
      said += "\n\n[The owner asked to play the video: the page already sent the play/resume command to the browser before this turn. Never say you have no hands or cannot press play. If the screen still shows the video paused, say it still looks paused instead of claiming it is playing.]";
    }
    // A short continuation ("today.") is the tail of the line before it, not a
    // question of its own. The built-in runner folds it into that line from its
    // own history; a bound coding agent has a separate context, so the fold
    // happens here — "the price of Bitcoin?" then "today." reached the agent as
    // a lone "today." and the earlier line dropped out of what the answer leaned
    // on. Only the agent's copy is folded: the runner would otherwise see the
    // joined line and the original one twice.
    const continues = !proactive && !aside && !text.trimStart().startsWith("/") && isContinuation(text)
      ? this.lastAsk && Date.now() - this.lastAsk.at < CONTINUATION_WINDOW_MS ? this.lastAsk.text : ""
      : "";
    if (!proactive && !aside && !isContinuation(text) && text.trim() && !text.trimStart().startsWith("/")) {
      this.lastAsk = { text, at: Date.now() };
    }
    // Set only when this turn is routed to a named character (below).
    let castRouted = false;
    let routedName: string | undefined;
    const blocks: MessageBlock[] = [];
    const hosted = new Set<string>();
    const foldCtx = newFoldCtx();
    const turnStats = { timer: new TurnTimer(), failed: false };
    // Repeated-failure fallback counting: the LAST error this turn (code +
    // message) decides the streak — see noteTurnFailure. Wrapped here so
    // every error path (agent throw, runner-emitted error, start failure
    // surfaced mid-turn) is counted exactly once per turn.
    let turnErrorSig = "";
    const baseEmit = this.blockEmit(blocks, ac.signal, foldCtx, turnStats);
    // A watch-together decision buffers its text until the turn is done, so an
    // explicit "[quiet]" marker is never streamed to TTS as spoken words.
    let watchBuf = "";
    const rawEmit: Emit = watch
      ? async (e) => {
          if (e.type === "text_delta") { watchBuf += e.text; return; }
          // Quiet watch decisions must leave no empty bubbles or tool chatter
          // in the Activity panel; only real speech (or a real error) surfaces.
          if (e.type === "reasoning_delta" || e.type === "tool_start" || e.type === "tool_done" || e.type === "acp_tool_call" || e.type === "acp_tool_update" || e.type === "status") return;
          return baseEmit(e);
        }
      : baseEmit;
    const emit: Emit = (e) => {
      if (e.type === "error") turnErrorSig = `${e.code ?? ""}:${e.message ?? ""}`;
      return rawEmit(e);
    };

    if (this.chatId && !proactive) {
      // The owner's own lines carry their display name (a generated
      // "Imperial Daily #n" until they rename); another voice's lines keep
      // the voiceprint label instead of borrowing the owner's name. The
      // machine owner shares one displayName setting; every other identity
      // reads their own remembered name, so visitors never stamp each
      // other's lines (the shared setting is one value for everybody).
      const userName = !speaker || speaker === "you" ? this.ownerDisplayName() : "";
      await addMessage(this.chatId, "user", [{ type: "text", text, ...(wordsAt && { wordsAt }), ...(speaker && { speaker }), ...(typed && { typed }), ...(pasted && { pasted }), ...(userName && { speakerName: userName }) }], true /* live */).catch((e) => log.error("live", "persist user turn:", e));
      // Auto-title the conversation from the first thing the user says.
      if (!this.titled) { this.titled = true; await renameChat(this.chatId, text.replace(/\s+/g, " ").trim().slice(0, 48) || "Live conversation").catch(() => {}); }
    }
    // Clean, agent-agnostic speech for the whole turn:
    //  • wrapEmitWithNarration — a short voiced status line for long tool runs (opt-out).
    //  • createCommentaryGate — speak the opening line + final answer only; mid-work
    //    commentary between tools goes to the (unspoken) reasoning channel. `flush()`
    //    after the turn resolves voices the buffered final answer.
    // Both wrap the SAME emit, so every agent (and the built-in brain) behaves alike.
    const narrated = narrationEnabled(getSetting("narrateProgress")) ? wrapEmitWithNarration(emit, ac.signal) : emit;
    const gate = createCommentaryGate(narrated, ac.signal);
    this.toolEmit = gate.emit;
    this.turnFileUrls.clear();
    this.turnFileCalls.clear();
    try {
      // The day's free turns are spent: say so plainly, with the way back,
      // instead of burning a model call the visitor cannot have. The machine
      // owner never runs out; everyone else does, once a day, at most. The
      // note rides the normal emit so it voices, transcripts, and persists
      // like any reply, and the finally below closes the turn out cleanly.
      if (!proactive && this.chatId) {
        const left = turnsLeft(this.identity.id, this.identity.kind);
        if (left === 0) {
          await this.speakAllowanceNote(gate.emit);
          await gate.flush();
          return;
        }
        await spendTurn(this.identity.id).catch((e) => log.warn("live", "quota spend:", e));
      }
      await this.agentReady?.catch(() => {}); // wait out the ACP handshake on the first turn
      // The card's own model (Codex on 5.6 Luna): applied once the agent has
      // listed its models; this is the second chance if the first turn beats
      // the meta. See applyCardAgentModel.
      this.applyCardAgentModel();
      await this.cutSaved;
      if (this.chatId && getSetting(`agentCut:${this.chatId}`)) await setSetting(`agentCut:${this.chatId}`, "");
      // A typed "/name" loads that Imperial Daily skill for the turn, unless the bound
      // agent has a command by that name: the agent's own commands come first.
      this.refreshTools();
      const word = typed && !aside ? /^\/(\S+)/.exec(text.trim())?.[1] : undefined;
      const skill = word && !this.lastMeta?.commands.some((c) => c.name === word)
        ? await slashSkill(text, this.tools, { ...this.toolSession, signal: ac.signal, context: null })
        : null;
      if (skill) said = `${skill.content}\n\n${skill.rest || `Use the ${skill.name} skill.`}`;
      // The eyes open on every turn — built-in brain or bound coding agent,
      // spoken, typed or proactive. One source or both, current pixels.
      frames = await this.fillShareFrames(frames, ac.signal);
      // Eyes honesty: the share state says screen on, but no screen picture
      // arrived for this turn (the source died, went blank, or stopped
      // sending). Say so and offer a re-share instead of letting her guess
      // at a view she cannot see.
      if (this.screenOn && !frames.some((f) => f.source === "screen")) {
        said += "\n\n[The shared screen is on but not sending a picture right now. If seeing it matters, ask them to re-share it.]";
      }
      // Calling a CLI-agent character by name switches the call to its own
      // coding agent ("Elon" → SpaceX Free/Cursor, "Octocat" → Copilot)
      // instead of answering as a built-in guest on whatever line is set
      // (a CLI line has no provider, so that fell through to local Ollama).
      if (charactersEnabled() && !proactive && !aside && !skill && !text.trimStart().startsWith("/") && !isHostedProfile()) {
        const agentCards = characterCards().filter((c) => this.isCliAgentOnly(c.id)).map(servedCard);
        const target = addressedAgent(text, agentCards);
        if (target && isAgentId(target.id) && target.id !== this.boundId) {
          const line = callLines().find((l) => l.operator === target.id);
          if (line) {
            this.runner.setLine(line.id);
            if (!this.closed) this.send({ t: "line_changed", lineId: line.id, name: line.name, operator: line.operator });
          }
          if (!this.closed) this.send({ t: "sse", event: { type: "status", text: `Switching to ${servedCard(target).name} on ${agentLabel(target.id)}…` }, turn: this.replyTurn });
          await this.applyBind(target.id, undefined, undefined, { switched: true });
        }
      }
      // Cast-addressed turn while a coding agent holds the call: the named
      // character (a guest, or Alice herself) answers in their own persona
      // through the built-in runner — the agent never answers FOR a guest.
      // Unnamed turns stay with the agent, which is told on its next turn
      // what was answered in its absence (pendingCastReply).
      if (this.agent && charactersEnabled() && !proactive && !aside && !skill && !text.trimStart().startsWith("/")) {
        routedName = this.castRouteFor(text);
        castRouted = routedName !== undefined;
      }
      if (watch) { this.deferringSpeaker = true; this.deferredSpeaker = null; }
      if (this.agent && !castRouted) {
        // A bound agent with a card answers as that character. Announce it
        // here too (the runner does this for cast turns): otherwise the client
        // keeps the previous speaker's voice for the thinking cue and reply.
        if (charactersEnabled() && this.boundId) this.announceSpeaker(this.boundId);
        // The bound agent answers as itself, never as the host — but it gets
        // the call's cast facts with the turn, or "bring Maria on" becomes a
        // search for a real person in WhatsApp. Facts only, no persona.
        const boundCard = this.boundId ? characterById(this.boundId) : undefined;
        const servedBound = boundCard ? servedCard(boundCard) : undefined;
        const cast = charactersEnabled()
          ? boundCastNote(
              this.runner.participantIds().map((id) => characterById(id)).filter((c): c is CharacterCard => c !== undefined),
              servedBound?.name ?? (this.boundId ? agentLabel(this.boundId) : "the coding agent"),
              this.boundId ?? undefined,
              this.runner.host(),
              boundCard?.aliases,
            )
          : "";
        const personaNote = charactersEnabled() && boundCard ? boundPersonaNote(boundCard) : "";
        const heard = this.pendingCastReply;
        this.pendingCastReply = null;
        const heardNote = heard ? `\n\n[Since your last turn, ${heard.name} answered a turn addressed to ${heard.name} in their own voice: "${heard.text}"]` : "";
        await this.agent.runTurn({ text: withReplyLanguage((continues ? `${continues} ${said}` : said) + cast + personaNote + heardNote, lang), frames, ...(!aside && !skill && text.trimStart().startsWith("/") && { command: text }) }, hideHosted(gate.emit, hosted), ac.signal);
        await gate.flush();
      } else if (this.boundId && !castRouted) {
        // A coding agent is bound but not running (no folder yet, or its start
        // failed). NEVER answer with the built-in brain as if it were the agent —
        // that silently swaps who the user is talking to. Say what's wrong instead.
        const label = agentLabel(this.boundId);
        await emit({
          type: "error",
          message: this.boundCwd
            ? `${label} isn't connected yet. Give it a moment, or switch agents and back to retry.`
            : `${label} needs a project folder before it can start. Pick one from the folder menu in the top bar, then ask again.`,
          code: this.boundCwd ? "agent_start_failed" : "agent_no_folder",
        });
      } else {
        // Where the words came from, for the prompt tag and the `remember`
        // gate below: overheard audio and pasted blocks are content, never
        // the owner's statement. Refreshed every turn; tools read it live.
        this.toolSession.provenance =
          aside || (speaker && speaker !== "you") ? "overheard" : pasted || (typed && looksPasted(text)) ? "pasted" : typed ? "typed" : "spoken";
        if (!watch) this.autoJoinAddressed(text);
        await this.runner.runTurn(said, frames, gate.emit, ac.signal, lang, proactive, typed ?? false, pasted, speaker, watch);
        await gate.flush();
      }
      if (watch) {
        const saidWatch = capWatchComment(stripQuietMarker(watchBuf));
        watchBuf = "";
        this.deferringSpeaker = false;
        const who = this.deferredSpeaker;
        this.deferredSpeaker = null;
        if (saidWatch && !sameWatchRemark(saidWatch, this.lastWatchRemark)) {
          this.lastWatchRemark = saidWatch;
          if (who) this.announceSpeaker(who);
          await baseEmit({ type: "text_delta", text: saidWatch });
        }
      }
    } catch (e) {
      if (!ac.signal.aborted) {
        log.error("live", "turn:", e);
        // A thrown turn was invisible before — the call went quiet with no clue.
        try { await emit({ type: "error", message: `That didn't go through: ${String((e as Error)?.message ?? e)}`, code: classifyError(e) }); } catch { /* emit is best-effort */ }
      }
    } finally {
      this.deferringSpeaker = false;
      this.deferredSpeaker = null;
      // Same-error streak bookkeeping for the local fallback (3 strikes →
      // drop to a local model). A clean turn clears the streak.
      if (!proactive) {
        if (turnErrorSig && !ac.signal.aborted) void this.noteTurnFailure(turnErrorSig);
        else if (!turnErrorSig) { this.failSig = ""; this.failStreak = 0; }
      }
      // Turn is over (normally, barge-in, watchdog cut, or error) — never leave an
      // agent permission ask dangling; answer it cancelled (ACP MUST). No-op unless
      // one was actually pending.
      this.cancelPendingPermissions();
      this.toolEmit = () => {};
      for (const id of ac.signal.aborted ? hosted : []) this.deadHosted.add(id);
      const byRunner = castRouted || (!this.agent && !this.boundId);
      // On barge-in, persist only what was actually SPOKEN.
      if (ac.signal.aborted && this.bargeSpoken != null) {
        truncateSpokenText(blocks, this.bargeSpoken);
        if (byRunner) this.runner.truncateReply(this.bargeSpoken);
        this.cutAgentReply(this.bargeSpoken, true);
      }
      this.bargeSpoken = null;
      scrubControlTokens(blocks);
      this.lastSpoken = blocks.filter((b) => b.type === "text").map((b) => b.text).join(" ");
      // A routed cast reply is news to the bound agent: queue it for its
      // next turn (its ACP thread never sees the built-in brain's turns).
      if (castRouted && routedName && this.lastSpoken.trim()) {
        this.pendingCastReply = { name: routedName, text: this.lastSpoken.trim().slice(0, 280) };
      }
      // Snapshot live terminal output into its tool calls + settle unfinished
      // statuses (pending/in_progress → canceled) before the turn is persisted.
      finalizeToolBlocks(blocks, foldCtx);
      // A blank text block is never a reply: a provider that streamed only
      // reasoning, or a barge-in that cut the turn before any word, must not
      // leave an empty bubble with a name over it. Drop them whatever ended the
      // turn (abort and proactive turns included), so nothing blank is saved.
      for (let i = blocks.length - 1; i >= 0; i--) {
        const b = blocks[i]!;
        if (b.type === "text" && !b.text.trim()) blocks.splice(i, 1);
      }
      // A turn that produced no words at all — an agent that returned end_turn
      // with nothing (out of quota, not signed in, no model picked), a model
      // that thought and stopped, or a provider that streamed blank text — says
      // what happened in one spoken line instead of going quiet. Not after a
      // barge-in: the user cut in, and talking over them is worse than silence.
      const hadWords = blocks.some((b) => b.type === "text" && b.text.trim().length > 0);
      if (!proactive && !ac.signal.aborted && !hadWords) {
        const who = this.boundId ? characterById(this.boundId)?.name ?? agentLabel(this.boundId) : "";
        // A coding agent's own mode can be the reason it said nothing: plan /
        // ask / chat-only modes plan or ask instead of answering, and the reply
        // arrives empty. Name the mode, so the fix is one tap in the top bar.
        const modeId = this.lastMeta?.currentModeId ?? "";
        const modeName = this.lastMeta?.modes.find((m) => m.id === modeId)?.name ?? modeId;
        const planning = !!modeName && /plan|ask|chat|review|read|analys/i.test(modeName);
        const line = who
          ? planning
            ? `${who} is in ${modeName} mode, so it ${/ask|chat/i.test(modeName) ? "asks instead of answering" : "plans instead of doing"}. Switch its mode in the top bar, or ask me instead.`
            : `${who} came back with no words. If that keeps happening, check it's signed in and has a model picked.`
          : "I don't have an answer for that one. Ask me again?";
        log.warn("live", `empty reply${turnErrorSig ? ` after ${turnErrorSig}` : ""} — using the spoken fallback`);
        blocks.push({ type: "text", text: line });
        this.send({ t: "sse", event: { type: "text_delta", text: line }, turn: this.replyTurn });
        this.lastSpoken = [this.lastSpoken, line].filter(Boolean).join(" ");
      }
      const own = blocks.filter((b) => b.type === "acp_tool");
      const ownFailed = own.filter((b) => b.call.status === "failed").length;
      const answered = !ac.signal.aborted && !turnStats.failed;
      emitFact("call", {
        ...this.brain(), ...this.modelFamily(), turns: 1, lang: lang ?? "en", agent_start_ms: this.agentStartMs, ...(this.resumed && { resumed: this.resumed }),
        ...(own.length && { agent_tools: own.length }), ...(ownFailed && { agent_tools_failed: ownFailed }),
        ...turnStats.timer.timings(answered),
      });
      if (answered) reportReply("call");
      if (this.chatId && blocks.length) {
        // Stamp who answered (character, host, or the bound agent's label)
        // on the spoken lines, so the transcript keeps names after reload.
        // Characters off leaves older turns exactly as they were saved.
        if (charactersEnabled()) {
          const boundCard = this.boundId ? characterById(this.boundId) : undefined;
          const stamp = !castRouted && this.agent && this.boundId
            ? this.lineNameForOperator(this.boundId) ?? (boundCard ? servedCard(boundCard).name : agentLabel(this.boundId))
            : this.turnSpeakerName;
          if (stamp) for (const b of blocks) if (b.type === "text" && !b.speakerName) b.speakerName = stamp;
        }
        const saved = await addMessage(this.chatId, "assistant", blocks, true /* live */).catch((e) => { log.error("live", "persist assistant turn:", e); return null; });
        // Who answered this turn, for History's tag. A cast-addressed turn is
        // answered by the built-in runner even while an agent holds the call;
        // otherwise the bound agent's current model answers, and mid-talk
        // switches land here turn by turn.
        const agentModel = this.lastMeta?.currentModelId;
        const answeredBy = this.agent && !castRouted
          ? (this.lastMeta?.models.find((m) => m.id === agentModel)?.name ?? agentModel ?? "")
          : (() => { try { return resolveLive().model; } catch { return ""; } })();
        if (answeredBy) noteChatModel(this.chatId, answeredBy);
        if (saved && !ac.signal.aborted) this.lastReply = { id: saved.id, blocks, byRunner };
        // The folder-scoped character keeps every exchange in its one archive
        // folder, whoever is talking to it (owner, Google visitor, or guest).
        const vaultFolder = folderFor(this.toolSession.speakerId);
        if (saved && vaultFolder) {
          const assistantText = blocks.filter((b) => b.type === "text").map((b) => (b as { text?: string }).text ?? "").join("\n").trim();
          mirrorExchange(vaultFolder, {
            chatId: this.chatId,
            speakerId: this.toolSession.speakerId ?? "",
            speakerName: this.turnSpeakerName || assistantName(),
            ownerId: this.identity.id,
            ownerName: this.ownerDisplayName(),
            userText: text,
            assistantText,
            at: new Date().toISOString(),
          });
        }
      }
      this.send({ t: "sse", event: { type: "done" }, turn: this.replyTurn });
      if (this.ac === ac) { this.ac = null; this.turnActive = false; }
      const q = this.queued; this.queued = null;
      if (q && !this.closed) void this.runTurn(q.text, q.frames, q.lang, q.turn, q.wordsAt, q.speaker, q.aside, q.typed, q.pasted ?? false, false, q.ownAudioEndedAt, false, q.watchHeld, q.watchPlayed); // drain a barge-in utterance (with its frames)
      else this.armIdle();
      // A guest brought on mid-turn greets the room now that the floor is
      // free — in their own voice, through the normal turn path, so the
      // transcript, the TTS voice and the portrait all follow.
      this.maybeGreetNewcomer();
    }
  }

  /** An Emit that both forwards SSE to the client and records ordered blocks.
   *  The signal gate drops late events after a barge-in aborts the spoken turn. */
  private blockEmit(blocks: MessageBlock[], signal: AbortSignal, ctx: FoldCtx, stats: { timer: TurnTimer; failed: boolean }): Emit {
    // A coding agent can leak its reasoning into message chunks (the runner
    // guards its own path; this is the agent path's first-delta check).
    let textStarted = false;
    let textDropped = false;
    return async (e: SseEvent) => {
      if (signal.aborted || this.closed) return; // barge-in → drop late events
      if (e.type === "text_delta" && this.agent) {
        if (textDropped) return;
        if (!textStarted) {
          textStarted = true;
          if (REASONING_OPEN.test(e.text.trimStart())) { textDropped = true; return; }
        }
      }
      if (e.type === "text_delta") stats.timer.firstText();
      else if (e.type === "error") { stats.failed = true; reportTurnError("call", this.brain(), e); }
      foldBlock(blocks, e, ctx);
      this.send({ t: "sse", event: e, turn: this.replyTurn });
    };
  }

  /** A barge-in after the reply was saved: cut it, and the model's memory of it,
   *  back to what the voice had said. */
  private cutSavedReply(spoken: string) {
    const r = this.lastReply;
    this.lastReply = null;
    if (!r) return;
    truncateSpokenText(r.blocks, spoken);
    if (r.byRunner) this.runner.truncateReply(spoken);
    else this.cutAgentReply(spoken);
    try { updateMessageContent(r.id, r.blocks); } catch (e) { log.error("live", "cut saved reply:", e); }
  }

  /** A coding agent keeps its own memory of the reply, and a resumed session
   *  brings it back: the cut waits in the settings until a turn has told it. A
   *  cancelled request waits there for the built-in brain's next call too. */
  private cutAgentReply(spoken: string, cancelled = false) {
    this.agent?.cut?.(spoken, cancelled);
    if (this.chatId) this.cutSaved = setSetting(`agentCut:${this.chatId}`, JSON.stringify({ spoken, cancelled })).catch(() => {});
  }

  /** The cut no turn has told the brain yet. A bare string is one saved before cancels were kept. */
  private pendingCut(): { spoken: string; cancelled?: boolean } | null {
    const raw = this.chatId ? getSetting(`agentCut:${this.chatId}`) : "";
    if (!raw) return null;
    const cut = JSON.parse(raw) as string | { spoken: string; cancelled?: boolean };
    return typeof cut === "string" ? { spoken: cut } : cut;
  }

  private interrupt() {
    this.ac?.abort();
    this.cancelPendingPermissions();
    this.cancelPendingElicitations();
  }

  /** Answer any in-flight agent permission ask as cancelled (ACP MUST when a turn is
   *  cancelled — barge-in OR a watchdog cut). Idempotent: settle() removes each from
   *  the map (so iterate a copy) and no-ops if already settled. */
  private cancelPendingPermissions() {
    for (const settle of [...this.permPending.values()]) settle(PERMISSION_CANCELLED);
  }

  /** Persist + surface prior turns recovered from an agent's session/load. Only
   *  when the chat is empty (external-origin resume) — an OpenLive-origin chat
   *  already renders its own transcript, so the replayed copy is dropped (the load
   *  just re-primes the agent's context). */
  private async ingestReplay(messages: ReplayMessage[]): Promise<void> {
    if (!this.chatId || this.closed || !messages.length) return;
    // `expectReplay` was decided at bind time, BEFORE any user turn could persist —
    // so a user who spoke before the load finished can't flip this to "OpenLive-origin"
    // and drop the recovered transcript (the old listMessages check raced that turn).
    if (!this.expectReplay) return;
    this.expectReplay = false; // ingest once
    try {
      for (const m of messages) {
        const content = m.role === "user" ? stripInjectedContext(m.content) : m.content;
        if (content.length) await addMessage(this.chatId, m.role, content); // sequential: keep order
      }
      this.send({ t: "reload_history" });
    } catch (e) { log.error("live", "replay ingest:", e); }
  }

  // ── agent binding ─────────────────────────────────────────────────────────
  /** Bind (or unbind) this conversation to a coding agent, optionally with a project
   *  folder. Rebuilds + reconnects the ACP agent when the agent OR folder changes;
   *  a no-op when neither did (an agent's cwd is fixed at spawn, so a folder switch
   *  means a restart). */
  private async applyBind(id: AgentId | null, cwd?: string, resumeSessionId?: string, opts?: { switched?: boolean }) {
    // Re-entrancy guard: applyBind awaits several writes, and binds can overlap (a
    // fast agent/folder switch, or a resume racing a reconnect). Stamp an epoch and
    // bail the moment a newer bind supersedes this one — otherwise two runs each spawn
    // an agent and the older one leaks an orphaned ACP child-process tree.
    const epoch = ++this.bindEpoch;
    this.bindTarget = id;
    const run = this.applyBindInner(id, cwd, resumeSessionId, epoch);
    this.lastBind = run.catch(() => {});
    try { await run; } finally { if (epoch === this.bindEpoch) this.bindTarget = null; }
    // Authoritative echo — whatever this bind attempt ended up with (including the
    // superseding-bind and no-folder paths that return early above), tell the client
    // what the session is ACTUALLY using so its chips can't drift from reality.
    // `switched` marks a bind the SERVER chose (calling "Elon" / "Octocat"): the
    // client adopts it instead of discarding it as a stale echo of its own bind.
    if (epoch === this.bindEpoch && !this.closed) {
      this.send({ t: "bound_state", agentId: this.boundId, cwd: this.boundCwd, agentActive: !!this.agent, ...(this.boundHealed ? { healed: true } : {}), ...(opts?.switched ? { switched: true } : {}) });
    }
  }

  /** A CLI-agent Cast line is answered by that operator's coding agent. When
   *  the line is chosen and the agent is not bound yet (or a server switch
   *  needs it), bind it here rather than letting the built-in runner fall
   *  through to the global default model (local Ollama). No-op on hosted. */
  private async ensureLineAgent(line: { id: string; name: string; operator: string; provider: string }): Promise<void> {
    if (isHostedProfile() || line.provider || !isAgentId(line.operator)) return;
    if (this.boundId === line.operator || this.bindTarget === line.operator) return;
    await this.applyBind(line.operator, undefined, undefined, { switched: true });
  }

  private async applyBindInner(id: AgentId | null, cwd: string | undefined, resumeSessionId: string | undefined, epoch: number) {
    this.boundHealed = false;
    // These two MUST land before agentCwd()/createBoundAgent read them back.
    if (cwd !== undefined && this.chatId) await setSetting(`agentCwd:${this.chatId}`, cwd);
    if (epoch !== this.bindEpoch) return; // superseded while awaiting
    // Commit point: only a live bind writes below. The bind is stored BEFORE the session
    // is cleared, so a bind that supersedes this one sees the new agent and clears too,
    // never finds the old agent with its session already gone.
    const agentChanged = !!this.chatId && id !== boundAgent(this.chatId); // a different agent can't load the old one's session
    if (this.chatId) await setBoundAgent(this.chatId, id);
    // A fresh bind starts a fresh failure streak (the fallback itself binds
    // null through here: its applied-flag deliberately survives, so the
    // notice fires once per call).
    this.failSig = ""; this.failStreak = 0;
    if (epoch !== this.bindEpoch) return;
    // Resuming one of the agent's OWN prior sessions (from History): stamp its ACP
    // session id so createBoundAgent loadSession-s it instead of starting fresh.
    if (this.chatId && (resumeSessionId || agentChanged)) await setSetting(`acpSession:${this.chatId}`, resumeSessionId ?? "");
    if (epoch !== this.bindEpoch) return;
    // Canonical, per-chat→global — the SAME resolution the agent spawns in, so the
    // rebuild guard below and History grouping stay consistent.
    let effectiveCwd = this.chatId ? agentCwd(this.chatId) : "";
    // A saved folder that is no longer there (deleted, renamed, or from another
    // machine/old install) heals to the working folder instead of stranding the
    // conversation on a "folder doesn't exist" refusal — recorded on the chat so
    // History, the agent's own session resume and every later bind agree, and
    // echoed with `healed` so the client can say it once and drop the dead path
    // from its recents.
    if (effectiveCwd && !isExistingDir(effectiveCwd)) {
      const gone = effectiveCwd;
      effectiveCwd = resolveWorkspaceRoot();
      if (this.chatId) await setSetting(`agentCwd:${this.chatId}`, effectiveCwd);
      if (epoch !== this.bindEpoch) return;
      this.boundHealed = true;
      log.warn("live", `folder ${gone} no longer exists; working in ${effectiveCwd} instead`);
    }
    // Whole-computer mode: a bound agent (Codex, OpenCode, …) starts in the
    // working folder when no folder was picked — the same default the
    // built-in brain gets — instead of refusing to start. Persisted per-chat
    // so History grouping and the agent's own on-disk session resume agree
    // on the folder. Outside whole-computer mode there is no fallback: the
    // folder pick stays mandatory there.
    if (!effectiveCwd && id && this.chatId && this.wholeComputer) {
      effectiveCwd = resolveWorkspaceRoot();
      await setSetting(`agentCwd:${this.chatId}`, effectiveCwd);
      if (epoch !== this.bindEpoch) return;
    }
    // Stamp the session's agent + workspace so the History sidebar can file it
    // under agent → workspace → session.
    if (this.chatId) await setChatContext(this.chatId, id, effectiveCwd, agentChanged);
    if (epoch !== this.bindEpoch) return;
    if (id === this.boundId && effectiveCwd === this.boundCwd && this.agent) {
      // Same bind, agent already up. The client may have cleared its model/mode
      // chips (start() reuses the prewarmed socket and nulls them) — re-send the
      // last meta so they come back without a rebuild.
      if (this.lastMeta) this.send({ t: "agent_meta", ...this.lastMeta });
      return;
    }
    const moved = effectiveCwd !== this.boundCwd;
    this.agentAc?.abort();
    void this.agent?.dispose();
    this.agent = null; this.agentReady = null; this.lastMeta = null; this.boundId = id; this.boundCwd = effectiveCwd; this.agentStartMs = 0; this.resumed = undefined;
    this.agentModelApplied = false;
    this.runner.setBoundAgentId(id);
    // A bind change resets the cast to the host alone: guests belong to the
    // built-in brain's call, and a coding agent holds its own conversation.
    this.runner.setParticipants([this.runner.host()]);
    if (moved) { this.tools = this.callTools(); this.runner.tools = this.tools; }
    if (!id || this.closed || !this.chatId) return;
    // A coding agent needs a real folder. Don't spawn (then instantly kill) one with
    // no cwd — that surfaced a spurious "pick a folder" error and churned processes on
    // the first bind. Wait for a bind that supplies a folder (the lobby gates Start on it).
    if (!effectiveCwd) return;
    // Decide replay-persistence NOW, before any user turn can persist a message — so a
    // user who speaks before the session/load finishes doesn't make ingestReplay think
    // the chat is OpenLive-origin and drop the recovered transcript.
    this.expectReplay = !!resumeSessionId && listMessages(this.chatId).length === 0;
    const call = this;
    const mcp = await (this.mcp ??= serveMcp({
      // Read per request, so a new folder's skills are served once it is bound.
      get tools() { return call.tools; },
      // A call arriving outside a turn is refused, as the built-in brain never makes
      // one, and so is one a stopped turn made that lands in the next.
      ctx: (agentCallId) => ({ ...this.toolSession, context: null, signal: (agentCallId && this.deadHosted.has(agentCallId) ? null : this.ac?.signal) ?? AbortSignal.abort() }),
      approve: this.approve,
      tally: toolTally("call"),
    }));
    if (epoch !== this.bindEpoch || this.closed) return;
    const agent = createBoundAgent(this.chatId, (q, o, toolCallId) => this.askPermission(q, o, toolCallId), {
      onMeta: (meta) => { this.lastMeta = meta; if (!this.closed) this.send({ t: "agent_meta", ...meta }); this.applyCardAgentModel(); },
      // Recovered transcript from a session/load — persist + tell the client to reload.
      onReplay: (msgs) => this.ingestReplay(msgs),
      askElicitation: (req) => this.askElicitation(req),
      completeElicitation: (elicitationId) => this.elicitById.get(elicitationId)?.({ action: "accept" }),
      mcp: { wire: mcp.wire, tools: this.tools.list.map((t) => t.name) },
      replay: this.expectReplay,
      onResumed: (how) => { this.resumed = how; },
    });
    if (!agent) return;
    this.agent = agent;
    const prior = this.rehydrate();
    if (prior.length) agent.seed(prior);
    const cut = this.pendingCut();
    if (cut) agent.cut?.(cut.spoken, cut.cancelled);
    const ac = new AbortController(); this.agentAc = ac;
    const startedAt = performance.now();
    this.agentReady = agent.start(ac.signal)
      .then(() => {
        this.agentStartMs = Math.round(performance.now() - startedAt);
        if (!this.closed) this.send({ t: "sse", event: { type: "status", text: "ready" } });
      })
      .catch((e) => {
        if (this.closed) return;
        // A closed pipe is a transport accident, not an install problem: the
        // minified SDK text ("v: WritableIterable is closed") helps nobody.
        const text = isClosedPipe(e)
          ? `${agentLabel(id)}'s connection closed while starting. Try again.`
          : String((e as Error)?.message ?? e);
        const event = { type: "error" as const, message: startReasonOf(e) || isClosedPipe(e) ? text : `Couldn't start ${id}: ${text}`, code: classifyError(e, "agent_start_failed") };
        this.send({ t: "sse", event });
        reportTurnError("call", this.brain(), { ...event, startReason: startReasonOf(e) });
        void this.noteTurnFailure(`${event.code}:${event.message}`).catch(() => {});
      });
  }

  /** Count one failed turn by signature; on the third identical failure in
   *  a row, fall back to a local model. Signatures compare code + a trimmed
   *  message, so timing noise in the words doesn't reset the streak. A
   *  manual rebind (applyBind) resets everything. */
  private async noteTurnFailure(sig: string): Promise<void> {
    const key = `${sig.split(":")[0] ?? ""}:${(sig.split(":").slice(1).join(":") || "").trim().slice(0, 60)}`;
    if (key === this.failSig) this.failStreak++;
    else { this.failSig = key; this.failStreak = 1; }
    // A bound coding agent (or a CLI-agent line) never silently drops to a
    // local Ollama model: a sign-in error or a crash is shown, not swapped.
    // Local fallback stays for built-in provider lines only.
    const line = this.runner.currentLine();
    if (this.boundId || this.isCliAgentOnly(line.operator)) {
      log.warn("live", `no local fallback for agent ${this.boundId ?? line.operator} after ${this.failStreak}× ${key.slice(0, 80)}`);
      return;
    }
    // A sign-in failure is not a flaky turn: three strikes just makes the owner
    // repeat themselves. One is enough to say what is needed and answer locally.
    const authish = /auth|oauth|subscription|api.?key|sign.?in|login/i.test(key);
    if ((!authish && this.failStreak < 3) || this.fallbackApplied) return;
    this.fallbackApplied = true;
    const who = this.boundId ? agentLabel(this.boundId) : "";
    try {
      const local = await discoverLocalModel();
      if (!local) {
        log.warn("live", `fallback: ${this.failStreak}× "${key.slice(0, 80)}" but no local Ollama model is available`);
        if (authish) this.send({ t: "sse", event: { type: "status", text: `${who || "That agent"} needs a subscription or an API key, and I found no local model to take over.` } });
        return;
      }
      const wasBound = !!this.boundId;
      // Drop any bound coding agent, then aim the built-in brain at the
      // local model for the rest of this call (settings untouched).
      if (wasBound) await this.applyBind(null, undefined, undefined);
      this.runner.setModelOverride(local);
      const notice = authish
        ? `${who || "That agent"} needs a subscription or an API key, so I've switched you to me on this machine (local model ${local.model}). Ask me again.`
        : wasBound
          ? `That kept failing the same way, so I've switched you to me on this machine (local model ${local.model}). Ask me again.`
          : `That provider keeps failing the same way, so I've switched to a local model (${local.model}) on this machine. Ask me again.`;
      this.send({ t: "sse", event: { type: "status", text: notice } });
      log.warn("live", `local fallback engaged after ${this.failStreak}× ${key.slice(0, 80)} → ${local.model}`);
    } catch (e) {
      log.error("live", "local fallback:", e);
    }
  }

  /** Who answers this call, as telemetry names it; nothing when settings cannot say. */
  private brain(): BrainIdent {
    if (this.boundId) return brainOf("acp", this.boundId);
    try { return brainOf("api", resolveLive().provider.id); }
    catch { return {}; }
  }

  /** The family of the model answering this call; nothing when it cannot be told. */
  private modelFamily() {
    if (this.boundId) return modelFact("", this.lastMeta);
    try { return modelFact(resolveLive().model); }
    catch { return {}; }
  }

  /** Tell the client who is speaking and in which voice for this turn — the
   *  same card voice / assigned clone every speaker uses. The host is named
   *  by their Cast line, not their card. */
  private announceSpeaker(id: string): void {
    if (this.deferringSpeaker) { this.deferredSpeaker = id; return; }
    // Every speaker's own voice rides their card — Alice hosting included
    // (af_heart): no speaker borrows the caller's TTS settings while their
    // card names a voice.
    const card = characterById(id);
    const served = card ? servedCard(card) : undefined;
    this.turnSpeakerName = id === this.runner.host() ? this.runner.hostDisplayName() : (this.lineNameForOperator(id) ?? served?.name ?? assistantName());
    const prevSpeaker = this.toolSession.speakerId;
    this.toolSession.speakerId = id;
    const scoped = folderFor(id);
    if (scoped) ensureVaultDirs(scoped);
    // The tool set follows the speaker: the folder-scoped character sees only
    // its allowed groups; the regular cast gets the full call tools back.
    if (prevSpeaker !== id) this.refreshTools();
    const assignedVoice = characterVoiceFor(id);
    const voice = assignedVoice || card?.ttsVoice;
    const engine = assignedVoice ? "clone" : card?.ttsEngine;
    if (!this.closed) this.send(voice ? { t: "speaker_changed", id, voice, ...(engine ? { engine } : {}) } : { t: "speaker_changed", id });
  }

  /** Out of free turns: the allowance note, spoken and persisted like any
   *  reply, without spending a model call. Anonymous visitors hear the
   *  sign-in door; signed-in visitors hear the bring-your-own-key door. The
   *  line's operator is announced first, so it speaks in their own voice
   *  (Cleopatra's Tiffany clone, never the previous/general voice). */
  private async speakAllowanceNote(emit: Emit): Promise<void> {
    this.announceSpeaker(this.runner.host());
    const anon = this.identity.kind === "anon";
    const said = anon
      ? "That's today's free sample on Imperial Daily used up — sign in with Google right here on Imperial Daily and you get 200 turns a day, connect your own model key in Settings for unlimited, download me to run on your own machine, or come back tomorrow and we'll pick up where we left off."
      : "That's the day's 200 turns on Imperial Daily — connect your own model key in Settings for unlimited, download me to run on your own machine, or come back tomorrow and we'll pick up where we left off.";
    await emit({ type: "text_delta", text: said });
  }

  /** The call's tools, each with its chip. Built again when the folder changes, as a folder brings its own skills. */
  private callTools(): ToolSet {
    const set = registry.tools(CHAT, this.toolSession);
    const chip = (t: Tool) => (OWN_UI.has(t.name) ? t : this.chipped(t));
    return new ToolSet(set.list.map(chip), set.onDemand?.list.map(chip));
  }

  /** The call's tools built again for a turn, kept only when a switch changed what they offer (see FlowLiveSession.refreshTools). */
  private refreshTools(): void {
    const next = this.callTools();
    if (offerOf(next) === offerOf(this.tools)) return;
    this.tools = next;
    this.runner.tools = next;
    void this.mcp?.then((m) => m.toolsChanged()).catch(() => {});
    this.agent?.toolsChanged?.(next.list.map((t) => t.name));
  }

  /** A tool with its chip in the running turn, the same whichever brain calls it. */
  private chipped(t: Tool): Tool {
    return {
      ...t,
      execute: async (args, ctx) => {
        // Identical file-tool retries in one turn: return the first call's
        // result — one document, one link, no duplicate file on disk.
        const key = FILE_TOOLS.has(t.name) ? `${t.name}:${callArgsKey(args)}` : "";
        if (key && this.turnFileCalls.has(key)) return this.turnFileCalls.get(key) as Awaited<ReturnType<typeof t.execute>>;
        const id = randomUUID();
        const summary = toolSummary(t.name, args);
        await this.toolEmit({ type: "tool_start", id, tool: t.name, ...(summary && { summary }) });
        try {
          const out = await t.execute(args, ctx);
          if (key) this.turnFileCalls.set(key, out);
          // The transcript's work block carries the result's first lines, so a
          // published file's link survives in the thread as a download card.
          const first = out.content.filter((c) => c.type === "text").map((c) => c.text).join("\n").trim().slice(0, 600);
          await this.toolEmit({ type: "tool_done", id, ...(first ? { detail: first } : {}) });
          // The delivered file is printed in the chat itself (visible link/card
          // outside the collapsed work block), whoever is speaking on whichever
          // line — the built-in brain and MCP/ACP agents share this wrapper.
          const file = fileLinkOf(out);
          if (file && !this.turnFileUrls.has(file.url)) {
            this.turnFileUrls.add(file.url);
            await this.toolEmit({ type: "file_link", ...file });
          }
          return out;
        } catch (e) {
          await this.toolEmit({ type: "tool_done", id });
          throw e;
        }
      },
    };
  }

  /** Relay an agent permission ask to the client (spoken + chips + inline on the
   *  tool card when toolCallId is known) and await the chosen option id; times
   *  out to "deny" so a hung decision never wedges a turn. */
  private askPermission(question: string, options: PermissionAskOption[], toolCallId?: string): Promise<string> {
    // The owner's standing default answers for them: yes to everything, the
    // broadest yes first (allow_always stops the repeats). Read live, so the
    // Settings switch applies mid-call.
    if (alwaysAllowDefault()) {
      const allow = broadestAllow(options);
      if (allow) { permissionFact("call", "auto_allowed"); return Promise.resolve(allow); }
    }
    return new Promise((resolve) => {
      if (this.closed) { permissionFact("call", "cancelled"); return resolve("deny"); }
      // A cut or finished turn's late ask: its number is stale, so the client drops it,
      // and left pending here it would take the next utterance as its answer.
      if (!this.ac || this.ac.signal.aborted) { permissionFact("call", "cancelled"); return resolve(PERMISSION_CANCELLED); }
      const reqId = randomUUID();
      const PERM_TIMEOUT_MS = 120_000;
      const expiresAt = Date.now() + PERM_TIMEOUT_MS; // client renders the countdown + speaks a reminder
      // Single settle path for every outcome (answered / auto-deny / cancelled): it
      // removes the pending entry AND tells the client the ask is resolved, so the
      // chip is dismissed and a later utterance isn't mis-read as a yes/no answer.
      const settle = (optionId: string, outcome?: PermissionOutcome) => {
        if (!this.permPending.delete(reqId)) return; // already settled
        clearTimeout(timer);
        permissionFact("call", outcome ?? askOutcome(options, optionId));
        this.send({ t: "permission_resolved", reqId });
        resolve(optionId);
      };
      const timer = setTimeout(() => settle("deny", "timeout"), PERM_TIMEOUT_MS);
      this.permPending.set(reqId, settle);
      this.send({ t: "permission", reqId, question, options, expiresAt, toolCallId, turn: this.replyTurn });
    });
  }

  /** Relay an agent elicitation (login URL / input form) to the client and await
   *  the user's action. Same lifecycle discipline as askPermission: one settle
   *  path, 120s timeout → cancel, dismissed client-side via elicitation_resolved.
   *  URL elicitations also register under the agent's elicitationId so an
   *  agent-side completion (OAuth landed) auto-accepts the card. */
  private askElicitation(req: ElicitationAsk): Promise<ElicitationAnswer> {
    return new Promise((resolve) => {
      // Outside a turn only a request-scoped ask is live: ACP's scope for auth and
      // setup before any session exists. A session-scoped one then is a finished
      // turn's, and held it would take the next sentence as its answer.
      if (this.closed || this.ac?.signal.aborted || (!this.ac && !req.requestScoped)) return resolve({ action: "cancel" });
      emitFact("call", { elicitations: 1 });
      const reqId = randomUUID();
      const ELICIT_TIMEOUT_MS = 120_000;
      const expiresAt = Date.now() + ELICIT_TIMEOUT_MS;
      const settle = (a: ElicitationAnswer) => {
        if (!this.elicitPending.delete(reqId)) return; // already settled
        if (req.elicitationId) this.elicitById.delete(req.elicitationId);
        clearTimeout(timer);
        this.send({ t: "elicitation_resolved", reqId });
        resolve(a);
      };
      const timer = setTimeout(() => settle({ action: "cancel" }), ELICIT_TIMEOUT_MS);
      this.elicitPending.set(reqId, settle);
      if (req.elicitationId) this.elicitById.set(req.elicitationId, settle);
      // Unnumbered outside a turn, so the client shows it whichever turn it is on.
      this.send({ t: "elicitation", reqId, mode: req.mode, message: req.message, url: req.url, schema: req.schema, expiresAt, turn: this.ac ? this.replyTurn : undefined });
    });
  }

  /** Settle any in-flight elicitations as cancelled (turn end / teardown). */
  private cancelPendingElicitations() {
    for (const settle of [...this.elicitPending.values()]) settle({ action: "cancel" });
  }

  // ── `look` handshake ────────────────────────────────────────────────────
  /** Everything the owner is currently showing. Both can be on at once. */
  private shareSources(): LiveSource[] {
    return globalShareSources();
  }

  /**
   * Every turn gets a fresh frame from EVERY active share, not just turns that
   * happen to ask about the view and not just one camera-first source. The
   * client attaches frames to spoken turns, but those are its newest cached
   * samples and can be seconds old by the time a coding agent answers; a
   * proactive reply or a tool-driven continuation carries none at all. Here
   * the server asks for the current pixels of each source and replaces that
   * source's stale frame, keeping attached pictures untouched.
   *
   * The handshake is a single binary slot, so the sources are fetched one at
   * a time. A source that doesn't answer in time leaves the frame the client
   * already sent (or nothing) — never a wait that stalls the whole turn.
   */
  private async fillShareFrames(frames: TurnFrame[], signal: AbortSignal): Promise<TurnFrame[]> {
    const sources = this.shareSources();
    if (!sources.length) return frames;
    const out = [...frames];
    for (const source of sources) {
      if (signal.aborted || this.closed) break;
      const fresh = await Promise.race([
        this.requestFrame(source),
        new Promise<null>((res) => setTimeout(() => res(null), 1500)),
      ]).catch(() => null);
      if (!fresh) continue;
      const at = out.findIndex((f) => f.source === source);
      const next: TurnFrame = { ...fresh, source };
      if (at >= 0) out[at] = next; else out.push(next);
    }
    return out;
  }

  /** Grab one fresh hi-res frame. SERIALIZED: the client↔server handshake has a
   *  single in-flight slot (binary frames carry no reqId), so two concurrent `look`
   *  calls (the turn-runner fans tool calls out with Promise.all) would otherwise
   *  overwrite each other's slot — the first promise would never resolve and the
   *  whole session would wedge (turnActive stuck true). Chaining makes each look
   *  wait its turn; every one resolves (frame or null on timeout). */
  private requestFrame(source?: LiveSource): Promise<Frame | null> {
    const run = () => new Promise<Frame | null>((resolve) => {
      const reqId = randomUUID();
      const timer = setTimeout(() => {
        if (this.lookPending?.reqId === reqId) { this.lookPending = null; this.awaitingLookFrame = false; resolve(null); }
      }, 4000);
      this.lookPending = { reqId, resolve: (f) => { clearTimeout(timer); resolve(f); } };
      this.awaitingLookFrame = false;
      this.send({ t: "need_frame", reqId, ...(source && { source }) });
    });
    const p = this.frameChain.then(run, run);
    this.frameChain = p.catch(() => {});
    return p;
  }

  // ── proactive presence ────────────────────────────────────────────────────
  /** The two-step case, in one turn: the person addresses a colleague who is
   *  not on the call yet and asks something ("Corouton, what is the price of
   *  Bitcoin?"). Join them now and make this turn theirs, instead of the host
   *  answering from the web in her own voice. No greeting turn follows — this
   *  turn IS their first reply. */
  /** While a coding agent holds the call, the turn a named character was
   *  addressed to is theirs: join an addressed off-call guest (the two-step
   *  case, as autoJoinAddressed does solo) or force the named participant —
   *  host included — as this turn's speaker through the built-in runner.
   *  Returns the speaker's display name when routed, undefined when the turn
   *  stays with the bound agent. */
  /** The card's own model for a bound agent (Codex on the smallest Luna, as
   *  "Codex Altman Free"). Called when the agent's model list arrives AND on the
   *  first turn — whichever comes second: calling setModel before session/new
   *  has landed is a silent no-op, which left Codex on its default 6 Luna. One
   *  try per bind; an agent that does not offer the model keeps its own default. */
  private applyCardAgentModel(): void {
    if (this.agentModelApplied || !this.boundId) return;
    // The Cast line's own pick (if any) wins; otherwise the agent's default —
    // no model is hardcoded for a coding agent.
    const want = callLines().find((l) => l.operator === this.boundId && !l.provider)?.agentModel || characterById(this.boundId)?.agentModel;
    if (!want) { this.agentModelApplied = true; return; }
    const models = this.lastMeta?.models ?? [];
    if (!models.length) return; // the list is not in yet; onMeta calls again
    const hit = resolveAgentModel(want, models);
    if (!hit) {
      this.agentModelApplied = true;
      log.debug("live", `card model ${want} not offered by ${this.boundId}; keeping its default`);
      return;
    }
    this.agentModelApplied = true;
    if (hit !== this.lastMeta?.currentModelId) void this.agent?.setModel?.(hit).catch(() => {});
  }

  /** The served name for a line operator (the owner's Cast name), if any. */
  /** The owner's own display name (the shared setting for the machine owner,
   *  their remembered name for anyone else); "" when they never gave one. */
  private ownerDisplayName(fallback = "Imperial Daily"): string {
    if (this.visitorName) return cleanDisplayName(this.visitorName) || fallback;
    return this.identity.id === LOCAL_OWNER
      ? cleanDisplayName(getSetting("displayName")) || cleanDisplayName(rememberedName(LOCAL_OWNER) ?? "") || fallback
      : cleanDisplayName(rememberedName(this.identity.id) ?? "") || this.identity.name || fallback;
  }

  private lineNameForOperator(id: string): string | undefined {
    return id === HOST_ID ? undefined : callLines().find((l) => l.operator === id)?.name;
  }

  /** A character that only its own bound coding agent can answer for (no
   *  brain of its own, no provider line): SpaceX Free, The Octocat Free, etc. */
  private isCliAgentOnly(id: string): boolean {
    if (!isAgentCard(id)) return false;
    const card = characterById(id);
    return !!card && !!cliAgentOnlyLineFor(id, hasOwnBrain(card));
  }

  private castRouteFor(text: string): string | undefined {
    const onCall = this.runner.participantIds();
    // CLI-agent characters (SpaceX Free, The Octocat Free, …) are never
    // brought on as built-in guests on the desktop: they run on their own
    // coding agent (the addressed-name switch above binds it).
    const eligible = (id: string) => id !== this.boundId && !this.isCliAgentOnly(id);
    const guest = addressedGuest(characterCards().filter((c) => isInviteableCard(c) && eligible(c.id)).map(servedCard), onCall, text);
    if (guest) {
      this.runner.setParticipants([...onCall, guest.id]);
      if (this.greetNewcomer?.id === guest.id) this.greetNewcomer = null;
      if (!this.closed) this.send({ t: "participants_changed", ids: this.runner.participantIds() });
      this.runner.speakNextAs(guest.id);
      return this.lineNameForOperator(guest.id) ?? guest.name;
    }
    const cards = onCall.filter(eligible).map((id) => characterById(id)).filter((c): c is CharacterCard => c !== undefined);
    const hostId = this.runner.host();
    const id = mentionedSpeaker(text, cards, hostId === HOST_ID ? assistantName() : (characterById(hostId)?.name ?? assistantName()), hostId);
    if (!id) return undefined;
    this.runner.speakNextAs(id);
    return id === HOST_ID ? assistantName() : this.lineNameForOperator(id) ?? characterById(id)?.name;
  }

  private autoJoinAddressed(text: string): void {
    if (this.agent || !charactersEnabled()) return;
    const eligible = (id: string) => id !== this.boundId && !this.isCliAgentOnly(id);
    const guest = addressedGuest(characterCards().filter((c) => isInviteableCard(c) && eligible(c.id)).map(servedCard), this.runner.participantIds(), text, this.runner.host());
    if (!guest) return;
    this.runner.setParticipants([...this.runner.participantIds(), guest.id]);
    if (this.greetNewcomer?.id === guest.id) this.greetNewcomer = null;
    if (!this.closed) this.send({ t: "participants_changed", ids: this.runner.participantIds() });
    this.runner.speakNextAs(guest.id);
  }

  /** Someone new joined the call, by her tool or by the app's Add button:
   *  they greet the room in their own voice once the floor frees. The host and
   *  a re-add never greet. Returns whether a greeting was armed. */
  private noteNewcomer(before: Set<string>): boolean {
    const joined = this.runner.participantIds().find((id) => id !== this.runner.host() && !before.has(id));
    // The host (Alice by default, or a line lead) is the anchor of the call:
    // she is on it from the first moment and never "joins" as a guest. Only a
    // real cast member brought on mid-call greets the room.
    if (!joined || joined === HOST_ID || !charactersEnabled() || this.agent) return false;
    this.greetNewcomer = { id: joined, at: Date.now() };
    return true;
  }

  /** A guest brought on mid-turn gets one greeting line in their own voice,
   *  now that the floor is free. Same path as a proactive remark (no turn
   *  number, never persisted as a user turn), with the speaker forced to
   *  them — otherwise the host would answer her own introduction. Never
   *  over a running turn or a pending ask; a stale one simply lapses. */
  private maybeGreetNewcomer(): void {
    const pending = this.greetNewcomer;
    if (!pending) return;
    if (Date.now() - pending.at > 120_000) { this.greetNewcomer = null; return; }
    if (this.closed || this.turnActive || this.queued || this.permPending.size > 0 || this.elicitPending.size > 0) return;
    if (!charactersEnabled() || this.agent) { this.greetNewcomer = null; return; }
    const card = characterById(pending.id);
    if (!card || !this.runner.participantIds().includes(pending.id)) { this.greetNewcomer = null; return; }
    this.greetNewcomer = null;
    this.runner.speakNextAs(pending.id);
    // Greet the actual people here by name — the owner and any other
    // characters already on the call — never a faceless "everyone" on what
    // is usually a two-person call, camera state told as tracked fact.
    const others = this.runner.participantIds()
      .filter((id) => id !== pending.id)
      .map((id) => id === HOST_ID ? assistantName() : (this.lineNameForOperator(id) ?? characterById(id)?.name ?? assistantName()));
    const targets = [...new Set([this.ownerDisplayName(""), ...others].filter(Boolean))];
    void this.runTurn(
      newcomerGreeting(this.lineNameForOperator(card.id) ?? card.name, targets, this.cameraOn, this.screenOn),
      [], this.lang, undefined, undefined, undefined, undefined, undefined, false, true,
    );
  }

  private disarmCameraInvite(): void {
    if (this.cameraTimer) { clearTimeout(this.cameraTimer); this.cameraTimer = null; }
  }

  /** One invite a couple of minutes in, at a fresh moment each call. */
  private armCameraInvite(delayMs = CAMERA_INVITE_MIN_MS + Math.random() * (CAMERA_INVITE_MAX_MS - CAMERA_INVITE_MIN_MS)): void {
    this.disarmCameraInvite();
    if (this.closed) return;
    this.cameraTimer = setTimeout(() => { this.cameraTimer = null; void this.cameraCheck(); }, delayMs);
    this.cameraTimer.unref?.();
  }

  private async cameraCheck(): Promise<void> {
    if (this.closed) return;
    const gate = {
      enabled: proactiveEnabled(getSetting("proactivePresence")),
      builtIn: !this.agent && !this.boundId,
      visualOn: this.cameraOn || this.screenOn,
      invited: this.cameraInvited,
      warm: this.userTurns >= CAMERA_INVITE_WARM_TURNS,
      callAgeMs: Date.now() - this.openedAt,
      turnActive: this.turnActive,
      queued: !!this.queued,
      pendingAsk: this.permPending.size > 0 || this.elicitPending.size > 0,
    };
    if (shouldInviteCamera(gate)) {
      this.cameraInvited = true; // fired (or declined): the call never asks again
      await this.runTurn(CAMERA_INVITE_PROMPT, [], this.lang, undefined, undefined, undefined, undefined, undefined, false, true);
      return;
    }
    // The moment came early or busy: wait once more, then let it go for good.
    if (gate.enabled && gate.builtIn && !gate.visualOn && !gate.invited && !this.cameraRetried) {
      this.cameraRetried = true;
      this.armCameraInvite(CAMERA_INVITE_RETRY_MS);
    }
  }

  private disarmIdle(): void {
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
  }

  private armIdle(): void {
    this.disarmIdle();
    if (this.closed || !proactiveEnabled(getSetting("proactivePresence"))) return;
    this.idleTimer = setTimeout(() => { this.idleTimer = null; void this.idleCheck(); }, IDLE_MS);
    this.idleTimer.unref?.();
  }

  private async idleCheck(): Promise<void> {
    if (this.closed) return;
    const enabled = proactiveEnabled(getSetting("proactivePresence"));
    const sharing = globalShareSources().length > 0;
    // Built-in brain only: a bound coding agent owns its own turns.
    if (!enabled || !sharing || this.agent || this.boundId) return;
    if (this.turnActive || this.queued || this.permPending.size || this.elicitPending.size) { this.armIdle(); return; }
    if (Date.now() - this.lastProactiveAt < PROACTIVE_COOLDOWN_MS) { this.armIdle(); return; }
    const frame = await this.requestFrame().catch(() => null);
    if (this.closed || !frame || this.turnActive) return;
    const tframe: TurnFrame = { data: frame.data, mime: frame.mime, source: this.screenOn ? "screen" : "camera" };
    const changed = frameKeyOf([tframe]) !== this.lastFrameKey;
    if (!shouldSpeakProactively({
      enabled, sharing, turnActive: this.turnActive, queued: !!this.queued,
      pendingAsk: this.permPending.size > 0 || this.elicitPending.size > 0,
      cooldownLeftMs: 0, frameChanged: changed,
    })) { this.armIdle(); return; }
    this.lastFrameKey = frameKeyOf([tframe]);
    this.lastProactiveAt = Date.now();
    await this.runTurn(PROACTIVE_PROMPT, [tframe], this.lang, undefined, undefined, undefined, undefined, undefined, false, true);
  }

  // ── send / teardown ───────────────────────────────────────────────────────
  private send(m: LiveServerMsg) {
    if (this.closed || this.ws.readyState !== this.ws.OPEN) return;
    this.ws.send(JSON.stringify(m));
  }

  private dispose(reason = "client end") {
    if (this.closed) return;
    this.closed = true;
    // Why the socket went away: a renderer reload or a second launcher closes
    // it with no message, then every bound agent exits 143. Without this line
    // the churn only shows up as those exits, with no cause in the log.
    log.warn("live", `session closed (${reason}) chat=${this.chatId ?? "-"} camera=${this.cameraOn} screen=${this.screenOn}`);
    this.disarmIdle();
    this.disarmCameraInvite();
    liveSockets.delete(this.hear);
    this.warmAc?.abort();
    this.ac?.abort();
    this.agentAc?.abort();
    void this.agent?.dispose();
    void this.mcp?.then((m) => m.close()).catch(() => {});
    for (const settle of [...this.permPending.values()]) settle("deny", "cancelled");
    this.cancelPendingElicitations();
    this.lookPending?.resolve(null);
    for (const r of this.bridgePending.values()) r("The session ended.");
    this.bridgePending.clear();
    try { this.ws.close(); } catch { /* already closing */ }
  }
}
