"use client";

import { useCallback, useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { chatStore, isRepeatTurn, turnKey } from "@/lib/chatStore";
import { api } from "@/lib/api";
import { toast } from "@/lib/toast";
import { isAgentId, agentLabel, initialAgentModel } from "@companion/shared";
import { chooseScreenSource, isDesktop, notifyDesktop, openScreenSettings, screenPermissionStatus, systemScreenPickerTip } from "@/lib/platform";
import { confirmMicGone, micMissing } from "./micFallback";
import { LiveClient, type AgentId, type AgentMeta } from "./liveClient";
import { CameraCapture } from "./cameraCapture";
import { AudioPlayer } from "./audioPlayback";
import { deviceOptions, micOptions, openOwnMic } from "./devices";
import { VoiceEngine, type EnginePhase } from "./voiceEngine";
import { holdVideo, mediaPausedForSpeech, pauseVideoForSpeech, playVideo, refreshMediaStatus, releaseVideoHold, resumeVideoAfterSpeech, videoHeld } from "./watchMedia";
import { watchIntentFor } from "./watchIntent";
import { WATCH_BUFFER_CHARS, WATCH_MIN_GAP_MS, WATCH_POLL_MS, WATCH_SWITCH_GRACE_MS, looksAddressed, trackSubject, watchCommentReason } from "./watchTogether";
import { forNewVideo, isShush, loadWatchProfile, noteWatchOutcome, saveWatchProfile, watchHints } from "./watchProfile";
import { loadPipelineConfig } from "./pipelineConfig";
import { resolveSpeakerVoice } from "./voiceEngine";
import { placeTurn } from "./turnRoute";
import { browserVoiceAvailable, speakBrowserReply, stopBrowserVoice } from "./browserVoice";
import { labelJudgment } from "./addressee";
import { loadModels, modelsCachedSettled, modelsMatchConfig, VoiceEngineUnavailable } from "./models";
import { voiceGapMessage, voiceGaps } from "./capabilities";
import { kindMeta, toolActive } from "./toolMeta";
import { classifyYesNo, buildElicitationAnswer, optionForVerdict } from "./modalAnswer";
import { log } from "@/lib/log";
import { useLiveStore, type TypedDraft } from "./liveStore";
import { HOST_ID } from "@/lib/characters";
import { callFactProps, newCallFact, type CallEndedBy } from "./callFact";
import { perf } from "./perf";
import { speechFacts } from "./speechFacts";
import { featureUsed } from "../featureUse";
import { reportSetting, savedDefaultModel } from "../settingChanges";
import { useUi } from "../uiStore";
import { telemetry } from "../telemetry";
import { MIC_COPY } from "./micCopy";
import { shareReannounce } from "./shareAnnounce";
import { addressedCast, lineEchoFor } from "./castPick";
import { agentPrefsOf, chatPrefsOf, setAgentPrefs, setChatPrefs, useSessionPrefs } from "../prefs";
import { captionWords, heardText, wordsHeard } from "@companion/shared/speech/timing";

const NO_BANDS = [0, 0, 0, 0, 0];

const SCREEN_PERM_COPY = "Screen Recording is not granted to this dev app. In the macOS prompt or System Settings → Privacy & Security → Screen & System Audio Recording, enable the app named there (Electron or the terminal that launched it), then quit and reopen Imperial Daily.";

/** Electron grants screen capture through macOS TCC. When it is off, desktopCapturer
 *  returns no source and getDisplayMedia rejects as cancelled — say what actually
 *  happened instead of blaming the user. */
async function screenFailure(err: unknown): Promise<string> {
  const name = (err as { name?: string } | null)?.name ?? "";
  const msg = String((err as Error | null)?.message ?? "");
  // The browser's own picker: cancelling it is NotAllowedError too, and must not
  // be mistaken for the desktop app's TCC denial below.
  if (!isDesktop) {
    const cancelled = name === "NotAllowedError" || name === "AbortError" || /cancel|permission|denied/i.test(msg);
    if (cancelled) return systemScreenPickerTip() ?? "Screen share was cancelled.";
    return systemScreenPickerTip() ?? "Screen share failed.";
  }
  const status = await screenPermissionStatus();
  if (["denied", "not-determined", "restricted"].includes(status)) return SCREEN_PERM_COPY;
  if (name === "NotAllowedError" || name === "NotFoundError" || /permission|denied|no sources/i.test(msg)) return SCREEN_PERM_COPY;
  return "Screen share was cancelled.";
}

function abToBase64(ab: ArrayBuffer): string {
  const bytes = new Uint8Array(ab);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin);
}

// Per-conversation agent bind, remembered in ui.json (lib/prefs.ts) so reopening
// a conversation resumes the same agent. Sent to the server on connect + on change.
function readBind(chatId: string): AgentId | null {
  const v = chatPrefsOf(chatId).bind;
  return v && isAgentId(v) ? v : null;
}
// Spoken-answer interpreters for permission (yes/no) + elicitation (form-fill).
// Pure — extracted to ./modalAnswer so they're unit-tested (modalAnswer.test.ts).

/** Set a conversation's agent bind (store + ui.json). The live session pushes
 *  the change to the server via its boundAgent effect. Usable outside the call
 *  (e.g. the top-bar selector) — takes effect on the next connect if idle. */
export function setConversationBind(chatId: string, agentId: AgentId | null) {
  useLiveStore.getState().set({ boundAgent: agentId });
  // A model picked for one agent means nothing to another.
  setChatPrefs(chatId, agentId === readBind(chatId) ? { bind: agentId ?? "" } : { bind: agentId ?? "", model: "" });
}

const readCwd = (chatId: string): string => chatPrefsOf(chatId).cwd ?? "";
/** Recently-used project folders (most-recent first), for the top-bar quick-switch. */
export const recentFolders = (): string[] => useSessionPrefs.getState().recentFolders;
function addRecentFolder(path: string) {
  if (!path) return;
  useSessionPrefs.setState({ recentFolders: [path, ...recentFolders().filter((p) => p !== path)].slice(0, 8) });
}
/** Set a conversation's project folder (store + ui.json + recents). The live
 *  session pushes it to the server (restarting the agent there) via its effect. */
export function setConversationFolder(chatId: string, cwd: string) {
  useLiveStore.getState().set({ boundCwd: cwd });
  setChatPrefs(chatId, { cwd });
  addRecentFolder(cwd);
}

// Resuming one of an agent's OWN external sessions (from History): remember the ACP
// session id so the initial bind loadSession-s it. Sent on connect only.
const readResume = (chatId: string): string => chatPrefsOf(chatId).resume ?? "";
export function setConversationResume(chatId: string, sessionId: string) {
  setChatPrefs(chatId, { resume: sessionId });
}

// The live client of the ACTIVE session, so top-bar controls (rendered outside the
// hook) can switch the agent's model/mode mid-call. Single session at a time.
let activeLiveClient: LiveClient | null = null;

// Clone voices run on the one Chatterbox worker in the agent (cold load ~2.6 s
// plus reference embedding). Warm the selected speaker's profile BEFORE the
// first real sentence so sentence one is clean — without this the first line
// after choosing a cloned line (SpaceX Free, Carlton, Cleopatra, Radius, Codex)
// glitches while the worker and voice cache are still loading. One warm per
// profile a minute; the warm-up "Hi." is never played.
const warmedCloneAt = new Map<string, number>();
const CLONE_WARM_FRESH_MS = 60_000;
function warmCloneVoice(profileId: string | null | undefined): void {
  if (!profileId) return;
  const now = Date.now();
  if (now - (warmedCloneAt.get(profileId) ?? -Infinity) < CLONE_WARM_FRESH_MS) return;
  warmedCloneAt.set(profileId, now);
  void fetch("/api/voice/tts", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "Hi.", profileId }),
  }).then((r) => r.arrayBuffer()).catch(() => {});
}

// An agent only reveals its models/modes over ACP once it connects, so we cache the
// last-seen set per agent — the pre-call pickers populate from this, and the choice
// is remembered as a per-agent preference applied when the call connects.
export function cachedAgentMeta(agentId: AgentId | null): AgentMeta | null {
  if (!agentId) return null;
  try {
    const prefs = agentPrefsOf(agentId);
    if (!prefs.meta) return null;
    const meta = structuredClone(prefs.meta) as unknown as AgentMeta;
    if (!Array.isArray(meta.options)) meta.options = []; // tolerate pre-config-options caches
    if (!Array.isArray(meta.commands)) meta.commands = [];
    // Mode + model have their OWN dedicated pickers; drop any config option in those
    // categories so "Mode"/"Model" isn't rendered twice (agents report mode via both
    // SessionModeState and a category:"mode" option — and older caches kept it).
    meta.options = meta.options.filter((o) => o.category !== "mode" && o.category !== "model");
    // Reflect the model this chat picked, else the saved default, and the remembered
    // mode/option preference (validated against the cached set) so the pre-call pickers show them.
    meta.currentModelId = startModel(agentId, meta);
    const dp = prefs.mode;
    if (dp && meta.modes.some((m) => m.id === dp)) meta.currentModeId = dp;
    for (const o of meta.options) {
      const p = prefs.opts?.[o.id];
      if (p && o.values.some((v) => v.id === p)) o.currentId = p;
    }
    return meta;
  } catch { return null; }
}

/** What this chat starts on: its own pick, else the saved default model (when this is the default agent), else the agent's own. */
const startModel = (agent: AgentId, meta: AgentMeta): string | null =>
  initialAgentModel(meta.models, meta.currentModelId, chatPrefsOf(useUi.getState().activeChatId).model, savedDefaultModel(agent));

export function setConversationModel(modelId: string) {
  const agent = useLiveStore.getState().boundAgent;
  const shown = (useLiveStore.getState().agentMeta ?? cachedAgentMeta(agent))?.currentModelId;
  if (agent && modelId !== shown) reportSetting({ setting: "agent_model", value: "changed", subject: agent });
  if (agent) setChatPrefs(useUi.getState().activeChatId, { model: modelId });
  activeLiveClient?.setModel(modelId);
  const m = useLiveStore.getState().agentMeta ?? cachedAgentMeta(agent);
  if (m) useLiveStore.getState().set({ agentMeta: { ...m, currentModelId: modelId } });
}
export function setConversationMode(modeId: string) {
  const agent = useLiveStore.getState().boundAgent;
  if (agent) setAgentPrefs(agent, { mode: modeId });
  activeLiveClient?.setMode(modeId);
  const m = useLiveStore.getState().agentMeta ?? cachedAgentMeta(agent);
  if (m) useLiveStore.getState().set({ agentMeta: { ...m, currentModeId: modeId } });
}

// Orchestrates one live call. THICK CLIENT: the VoiceEngine runs VAD+STT+TTS
// on-device; this hook wires it to the /live socket (final text + camera frames
// + cancel), the camera, and the chat store, and owns a single leak-proof
// teardown that every close path routes through.
export function useLiveSession(chatId: string) {
  const set = useLiveStore((s) => s.set);
  const qc = useQueryClient();
  const boundAgent = useLiveStore((s) => s.boundAgent);
  const boundCwd = useLiveStore((s) => s.boundCwd);
  const cast = useLiveStore((s) => s.cast);
  const active = useLiveStore((s) => s.active);
  const activeLineId = useLiveStore((s) => s.activeLine);
  const client = useRef<LiveClient | null>(null);
  const engine = useRef<VoiceEngine | null>(null);
  const player = useRef<AudioPlayer | null>(null);
  const camRef = useRef<CameraCapture | null>(null);
  const screenRef = useRef<CameraCapture | null>(null);
  // Re-entrancy guards: a media toggle awaits getUserMedia/getDisplayMedia, and the
  // on/off decision reads store state that only flips AFTER the await — so two quick
  // taps both take the "on" branch and the first stream is orphaned (camera light
  // stuck on). These block the second tap until the first settles.
  const camBusy = useRef(false);
  const screenBusy = useRef(false);
  const assistantId = useRef<string | null>(null);
  // A typed-only call (no voice engine): the reply's text so far, and whether a
  // turn is still being answered (the engine's phase would say that otherwise).
  const textBuf = useRef("");
  const turnOpen = useRef(false);
  const permReminder = useRef<ReturnType<typeof setTimeout> | null>(null); // spoken "30s left" nudge
  const turnStartedAt = useRef(0); // notify "finished" only for turns that took real time
  const lastTurn = useRef<{ key: string; at: number } | null>(null); // one utterance reported twice must print/send once (chatStore.isRepeatTurn)
  const lastPreview = useRef({ text: "", at: 0 }); // predictive warm-up throttle
  const watchBusyRef = useRef(false); // a watch-together decision is in flight
  const watchVideoRef = useRef({ active: false, playing: false, url: "" });
  const watchBufRef = useRef("");
  const watchTopicRef = useRef<string[]>([]);
  const watchSubjectRef = useRef(false);
  const watchLastCommentRef = useRef(0);
  const watchProfileRef = useRef(loadWatchProfile());
  const watchCommentAtRef = useRef(0);      // when her last remark started voicing
  const watchCommentWordsRef = useRef("");  // the video stretch it was about
  const watchEvaluateRef = useRef<() => Promise<void>>(async () => {});
  const watchQueueRef = useRef<(text: string) => void>(() => {});
  const cwdHealTried = useRef(false); // one self-heal re-bind per session when the server lost the folder
  // The first line_changed on a fresh socket can be the server's boot default,
  // before it processes the line the app already sent. Only that echo may be
  // ignored with one re-send; every later echo is the server's truth.
  const awaitingFirstLine = useRef(false);
  const tornDown = useRef(false);
  const micFailAt = useRef(0); // last mic-fallback attempt: a reopen that fails reports its own failure, which must not re-trigger the fallback in a loop
  const fallBackMicRef = useRef<() => Promise<void>>(async () => {}); // the fallback below, reachable from handlers created before it
  // What the call reports about itself when it ends (see callFact.ts).
  const fact = useRef(newCallFact());
  const onPageHide = useRef<() => void>(() => {});
  const teardownRef = useRef<(endedBy?: CallEndedBy) => void>(() => {}); // for effects declared above teardown
  // Word-by-word transcript reveal, synced to the VOICE (not the generated stream):
  // `segText` = chunks of the CURRENT segment already voiced, `curChunk` = the one
  // revealing now, `revealRaf` = its frame. Tool activity is shown LIVE on tool_start
  // (see the onSse handler), not buffered.
  const segText = useRef("");
  const curChunk = useRef<string | null>(null);
  const revealRaf = useRef<number | null>(null);
  const revealAt = useRef<number[]>([]); // the revealing chunk's word onsets (ms), retimed as its audio comes in
  const revealStart = useRef(0); // when the revealing chunk began to voice (performance.now())
  const stopReveal = () => { if (revealRaf.current != null) { cancelAnimationFrame(revealRaf.current); revealRaf.current = null; } };
  const resetTranscript = () => { stopReveal(); segText.current = ""; curChunk.current = null; };
  // A tool/reasoning part "closes" the current spoken text segment. Snap the chunk
  // that's revealing to its full text, then RESET the accumulator — otherwise the
  // next segment's `base` (segText) still carries the pre-tool sentences, which
  // liveText writes into a fresh text part after the tool, duplicating them in the
  // Activity panel and exported Markdown. Reset-on-new-user-turn alone missed this.
  const closeSpokenSegment = useCallback(() => {
    if (curChunk.current == null && !segText.current) return;
    const id = assistantId.current;
    if (id && curChunk.current != null) {
      const full = segText.current ? `${segText.current} ${curChunk.current}` : curChunk.current;
      chatStore.liveText(chatId, id, full);
    }
    stopReveal();
    segText.current = "";
    curChunk.current = null;
  }, [chatId]);

  // A server turn (greeting, proactive remark) streams the same events as a
  // reply but carries no turn number, and no user turn was committed either.
  // It gets its OWN message: `assistantId` still points at the finished reply
  // of the last user turn (kept so trailing events can attach), so reusing it
  // printed a guest's greeting inside the host's bubble — she read as
  // "thinking" while the guest never visibly spoke.
  const serverTurn = useRef<string | null>(null);
  // `done` can arrive before the voice has revealed the last words (TTS plays
  // behind generation). The message stays the reveal target, but the next event
  // after that is a NEW remark and must open its own message.
  const serverTurnDone = useRef(false);
  // A deferred speaker name for a server-initiated turn (watch-together checks):
  // don't open an Activity bubble until there is actual speech to put in it.
  const serverSpeakerName = useRef<string | null>(null);
  const serverMsg = useCallback(() => {
    const p = placeTurn({ turnless: true, serverTurnId: serverTurn.current, serverTurnDone: serverTurnDone.current, assistantId: assistantId.current });
    if (p.openNew || !serverTurn.current) {
      serverTurn.current = chatStore.liveServerTurn(chatId);
      serverTurnDone.current = false;
      assistantId.current = serverTurn.current;
    }
    return serverTurn.current;
  }, [chatId]);

  // A server turn streams the same events as a reply but no user turn was ever
  // committed, so assistantId is still null and the words would voice with no
  // message to print into. Open one on first use instead.
  const ensureAssistantId = useCallback(() => {
    if (!assistantId.current) assistantId.current = chatStore.liveServerTurn(chatId);
    return assistantId.current;
  }, [chatId]);

  /** Where this turn's output lands: a turnless (server-initiated) turn gets
   *  its own message, a user turn keeps the one it opened. */
  const target = (turnless?: boolean) => (turnless ? serverMsg() : ensureAssistantId());

  // A minimised or hidden desktop window freezes rAF, and a call keeps running
  // there: snap the in-flight word reveal to its full chunk so the saved/visible
  // transcript never stalls mid-word. Voice/TTS are timer-driven and unaffected
  // (backgroundThrottling off).
  useEffect(() => {
    const onVis = () => {
      if (!document.hidden || revealRaf.current == null) return;
      stopReveal();
      const id = assistantId.current;
      if (id && curChunk.current != null) {
        const full = segText.current ? `${segText.current} ${curChunk.current}` : curChunk.current;
        chatStore.liveText(chatId, id, full);
      }
    };
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, [chatId]);

  // Desktop: scope the agent's reveal/open file ops to the bound project folder
  // (main process refuses paths outside it).
  useEffect(() => {
    (window as unknown as { openlive?: { setWorkspace?: (d: string) => void } }).openlive?.setWorkspace?.(boundCwd || "");
  }, [boundCwd]);

  // Desktop: the machine going to sleep mid-call would strand a zombie pipeline
  // (mic held, VAD stalled, TTS half-drained). End the call cleanly instead and
  // tell the user why — the conversation itself persists server-side, so Start
  // picks it right back up.
  useEffect(() => {
    const api = (window as unknown as { openlive?: { onPower?: (cb: (s: string) => void) => void } }).openlive;
    api?.onPower?.((state) => {
      if (state !== "suspend") return;
      if (!useLiveStore.getState().active) return;
      teardownRef.current("sleep_or_lock");
      set({ error: "Call paused while your machine slept or the screen locked. Press Start to pick it back up." });
    });
    // replace-on-subscribe in the preload: no unsubscribe needed
  }, [set]);

  // ── single teardown authority — releases EVERYTHING, always ───────────────
  const teardown = useCallback((endedBy: CallEndedBy = "other") => {
    if (tornDown.current) return;
    tornDown.current = true;
    awaitingFirstLine.current = false;
    // No Start, no call: leaving the lobby or a chat that never began reports nothing.
    if (fact.current.startedAt) {
      telemetry.fact("call_renderer", callFactProps(fact.current, endedBy, !!useLiveStore.getState().boundCwd, speechFacts(fact.current.mark)));
      fact.current = newCallFact();
    }
    stopReveal();
    if (permReminder.current) { clearTimeout(permReminder.current); permReminder.current = null; }
    window.removeEventListener("pagehide", onPageHide.current);
    if (activeLiveClient === client.current) activeLiveClient = null;
    // Hanging up mid-reply is a barge-in the server must hear before the close, or it
    // saves the whole generated reply instead of what was voiced.
    const phase = engine.current?.currentPhase();
    if (phase === "speaking" || phase === "thinking") client.current?.cancel(engine.current!.cutReply());
    try { client.current?.close(); } catch { /* */ }
    try { engine.current?.stop(); } catch { /* */ }              // destroys VAD + closes audio
    try { player.current?.close(); } catch { /* */ }             // free the audio ctx (also if start() failed before the engine)
    player.current = null;
    try { camRef.current?.stop(); } catch { /* */ }              // camera light off
    try { screenRef.current?.stop(); } catch { /* */ }             // stop screen share
    stopBrowserVoice();                                            // OS voice off with the call
    if (assistantId.current) { chatStore.liveFinish(chatId, assistantId.current); assistantId.current = null; }
    serverTurn.current = null;
    serverTurnDone.current = false;
    // The on-device voice worker is left running on purpose — kept warm for the
    // tab's lifetime so reopening Live is instant (no re-download / shader recompile).
    client.current = null; engine.current = null; camRef.current = null; screenRef.current = null;
    textBuf.current = ""; turnOpen.current = false; lastTurn.current = null;
    watchBusyRef.current = false;
    watchVideoRef.current = { active: false, playing: false, url: "" };
    watchBufRef.current = ""; watchTopicRef.current = []; watchSubjectRef.current = false;
    watchLastCommentRef.current = 0; watchCommentAtRef.current = 0; watchCommentWordsRef.current = "";
    // Keep `error` so the user sees why it ended; start() clears it next time.
    set({ active: false, phase: "off", textOnly: false, downloading: false, downloadPct: 0, cameraOn: false, screenOn: false, blurBg: false, muted: false, pttActive: false, cameraStream: null, screenStream: null, filesOpen: false, userCaption: "", userPartial: false, agentCaption: "", toolStatus: "", warming: false, permission: null, agentMeta: null, agentConnecting: false, todos: [], usage: null, terminals: {}, elicitation: null, typedQueue: [], screenPickerOpen: false, sharedSourceId: null, lostMicId: null, participants: ["alice"], activeSpeaker: "alice" });
  }, [chatId, set]);
  teardownRef.current = teardown;

  // Unmount ends the call. LiveDock is keyed by chat, so switching
  // conversations mid-call remounts it: without this, the old call stays
  // "active" in the store (its engine orphaned, mic held), and the new
  // chat's dial sees active=true and silently never starts — the stage
  // opens on "Ready to call" instead of the call. Idempotent via tornDown.
  useEffect(() => () => { teardownRef.current("switched_chat"); }, []);

  // The call is usable once Start has run and the link is up, whichever came last.
  const markReady = useCallback(() => {
    const f = fact.current;
    if (f.startedAt && f.startMs === undefined && f.startResult === "ok") f.startMs = performance.now() - f.startedAt;
  }, []);

  // Open the live socket + register every handler, binding this conversation's agent
  // the moment it connects. Shared by `prewarm` (pre-call: connect a bound agent to
  // fetch its models/modes) and `start` (layers the voice engine onto the SAME
  // connection — no second agent process). Returns the new or existing client.
  const ensureClient = useCallback((): LiveClient => {
    if (client.current) return client.current;
    // A drop is the link going from open to reconnecting; every failed retry after it is the same outage.
    let linkUp = false;
    const c = new LiveClient({
      // The engine may already be mid-turn (a turn spoken while connecting, or a reply
      // still playing across a reconnect), and it reports only changes: take its phase.
      onOpen: () => {
        linkUp = true;
        markReady();
        // A reconnect gets a fresh server session: a reply that was streaming to the
        // old one never finishes. A turn said while the link was down is still queued.
        if (turnStartedAt.current && !client.current?.queued) {
          turnStartedAt.current = 0;
          engine.current?.endAgentTurn();
          if (assistantId.current) chatStore.liveFinish(chatId, assistantId.current);
          toast("The connection dropped mid-answer. Just ask again.", "info");
        }
        set({ phase: engine.current?.currentPhase() ?? "idle", error: undefined, warming: true });
        const st = useLiveStore.getState();
        const nm = st.displayName?.trim();
        const named = !!nm && !/^Imperial Daily #\d+$/i.test(nm);
        client.current?.bind(st.boundAgent, st.boundCwd, readResume(chatId) || undefined, named ? nm : undefined);
        // Apply the preselected Cast line BEFORE sending the roster: otherwise
        // the server briefly treats the line's operator as a newcomer on the
        // old Alice line and arms a stale "Guest and Alice" greeting.
        awaitingFirstLine.current = true;
        if (st.activeLine) client.current?.setLine(st.activeLine);
        // The fresh server session starts with screenOn/cameraOn false, and
        // share state is otherwise announced only at toggle time — so a
        // reconnect silently blinded `look` while the preview stayed on.
        // Replay the store's truth right after bind.
        for (const a of shareReannounce(st)) client.current?.control(a);
        // Same for the cast: a fresh server session starts with the host alone.
        // Send the roster the chosen line implies (its operator leads; the old
        // host only stays if she was re-added) — not the stale teardown default,
        // which would make the anchor join as a "newcomer" and greet herself.
        const lineLead = st.lines?.find((l) => l.id === st.activeLine)?.operator ?? st.activeSpeaker;
        const roster = st.participants[0] && st.participants[0] !== lineLead
          ? [lineLead]
          : [lineLead, ...st.participants.filter((id) => id !== lineLead)];
        client.current?.setParticipants(roster);
        // Warm the line lead's cloned voice while connecting, before their first sentence.
        const lead = st.lines?.find((l) => l.id === st.activeLine)?.operator ?? st.activeSpeaker;
        const leadCard = st.cast.find((c) => c.id === lead);
        if (leadCard?.ttsEngine === "clone") warmCloneVoice(leadCard.ttsVoice);
      },
      onSpeaker: (id, voice, speakerEngine) => {
        set({ activeSpeaker: id });
        const st = useLiveStore.getState();
        const hostId = st.participants[0];
        const lineName = st.lines?.find((l) => l.id === st.activeLine)?.name;
        const operatorLineName = st.lines?.find((l) => l.operator === id)?.name;
        const name = id === hostId && lineName ? lineName : operatorLineName ?? (id === "alice" ? st.assistantName : st.cast.find((c) => c.id === id)?.name ?? st.assistantName);
        // A reply to something you said lands in the turn you opened. A
        // server-initiated turn (a guest's greeting, a watch remark, a quiet
        // watch check) has none open — defer its speaker name until there is
        // actual speech to put in a bubble, so a check that ends [quiet] can
        // never leave an empty "Alice:" entry in Activity.
        if (turnOpen.current) { if (assistantId.current) chatStore.setSpeakerName(chatId, assistantId.current, name); }
        else serverSpeakerName.current = name;
        // The reply's voice follows the speaker's card: a clone profile is
        // synthesized by the agent service wherever this browser runs
        // (models.ts cloneTts via /api/voice/tts), so it passes through
        // untouched — never swapped for a stock voice. A stock id only the
        // user's engine family lists, else the user's own configured voice.
        const speakerCard = st.cast.find((c) => c.id === id);
        const speakerSel = resolveSpeakerVoice(voice ?? speakerCard?.ttsVoice, speakerEngine ?? speakerCard?.ttsEngine, speakerCard?.ttsSpeed);
        if (speakerSel) engine.current?.setReplyVoice(speakerSel);
        if (speakerEngine === "clone") warmCloneVoice(voice);
      },
      // The server brought someone onto the call (her tool): take the roster
      // as authoritative, keeping the speaker only if they are still on it.
      // A guest with their own cloned voice warms it now, while she announces
      // them — their first line then speaks at once instead of cold-starting.
      // The line changed: the chip and the lead follow it, the thread stays.
      onLineChanged: (line) => {
        // A lobby pick sent on open can cross the server's boot echo of its
        // default line — re-apply it once for that first echo. An in-call pick
        // has no stale echo: bouncing its confirmation back to the old line
        // left the cast checkmark on Alice while the brain ran Radius's model.
        const echo = lineEchoFor(awaitingFirstLine.current, useLiveStore.getState().activeLine, line.lineId);
        awaitingFirstLine.current = false;
        if (echo.resend) { client.current?.setLine(echo.resend); return; }
        // The roster follows the lead: a new operator hosts alone (Alice
        // leaves unless re-added); a reconnect on the same host keeps guests.
        const st = useLiveStore.getState();
        const roster = st.participants[0] && st.participants[0] !== line.operator
          ? [line.operator]
          : [line.operator, ...st.participants.filter((id) => id !== line.operator)];
        useLiveStore.setState({ activeLine: line.lineId, activeSpeaker: line.operator, participants: roster });
        // The lead's own voice from the first moment — her first listening
        // cue and reply must not borrow the previous speaker's voice while
        // waiting for a speaker_changed that only rides her first turn.
        const opCard = st.cast.find((c) => c.id === line.operator);
        const opSel = resolveSpeakerVoice(opCard?.ttsVoice ?? (line.operator === "alice" || !opCard ? "af_heart" : undefined), opCard?.ttsEngine, opCard?.ttsSpeed);
        if (opSel) engine.current?.setReplyVoice(opSel);
        if (opCard?.ttsEngine === "clone") warmCloneVoice(opCard.ttsVoice);
      },
      onParticipants: (ids) => {
        const st = useLiveStore.getState();
        const before = new Set(st.participants);
        useLiveStore.setState({
          participants: ids,
          ...(ids.includes(st.activeSpeaker) ? {} : { activeSpeaker: ids[0] ?? HOST_ID }),
        });
        for (const id of ids) {
          if (before.has(id)) continue;
          const card = useLiveStore.getState().cast.find((c) => c.id === id);
          if (card?.ttsEngine === "clone" && card.ttsVoice) warmCloneVoice(card.ttsVoice);
        }
      },
      onReconnecting: () => {
        if (linkUp) { linkUp = false; fact.current.linkDrops++; }
        set({ phase: "reconnecting" });
      },
      onClose: () => teardown(),
      onError: (m, code) => set({ error: m, errorCode: code, agentConnecting: false }),
      // A timer or reminder went off: shown, and in a call said once the reply under way ends.
      onReminder: (title, body) => {
        toast(`${title}: ${body}`, "info");
        engine.current?.announce(`${title}: ${body}`);
      },
      // A session/load recovered prior turns (persisted server-side) — refetch so the
      // resumed transcript renders. preloadIfEmpty so a live turn the user started
      // during the refetch isn't wiped by the replace.
      onReloadHistory: () => { api.messages(chatId).then((m) => chatStore.preloadIfEmpty(chatId, m as never)).catch(() => {}); },
      // A bound agent wants permission: speak the ask and show approve/deny chips.
      // A spoken reminder fires ~30s before the server's auto-deny — a voice-first
      // user may not be looking at the countdown.
      onPermission: (reqId, question, options, expiresAt, toolCallId) => {
        set({ permission: { reqId, question, options, expiresAt, toolCallId } });
        engine.current?.ask(question);
        // High-stakes while unfocused: an unanswered ask auto-denies in 2 minutes.
        notifyDesktop("Permission needed", question);
        if (permReminder.current) clearTimeout(permReminder.current);
        const remindIn = (expiresAt ?? 0) - Date.now() - 30_000;
        if (remindIn > 0) permReminder.current = setTimeout(() => {
          if (useLiveStore.getState().permission?.reqId === reqId) engine.current?.say("Still waiting on that permission. I'll take it as a no in thirty seconds.");
        }, remindIn);
      },
      // The server settled the ask (answered elsewhere, auto-denied, or the turn was
      // cancelled) — drop the chip + reminder so a later utterance isn't swallowed as
      // a yes/no answer to a request that's already gone.
      onPermissionResolved: (reqId) => {
        if (useLiveStore.getState().permission?.reqId !== reqId) return;
        if (permReminder.current) { clearTimeout(permReminder.current); permReminder.current = null; }
        set({ permission: null });
      },
      // An agent elicitation: speak the ask, open login URLs hands-free, and show
      // the card (Done/Cancel for URLs, a real form for form mode).
      onElicitation: (e) => {
        set({ elicitation: e });
        if (e.mode === "url" && e.url) {
          engine.current?.ask(`${e.message} I opened your browser. Say done when you're finished, or cancel.`);
          const api = (window as unknown as { openlive?: { bridge?: (op: string, arg?: string) => Promise<string> } }).openlive;
          if (api?.bridge) void api.bridge("open_url", e.url);
          else window.open(e.url, "_blank", "noopener");
        } else {
          engine.current?.ask(`${e.message} I put a short form on screen.`);
        }
        notifyDesktop("Input needed", e.message);
      },
      onElicitationResolved: (reqId) => {
        if (useLiveStore.getState().elicitation?.reqId === reqId) set({ elicitation: null });
      },
      // The bound agent reported its selectable models/modes (or a switch landed).
      onAgentMeta: (meta) => {
        const agent = useLiveStore.getState().boundAgent;
        if (agent) setAgentPrefs(agent, { meta: meta as unknown as Record<string, unknown> });
        set({ agentMeta: meta, agentConnecting: false });
        // Apply the remembered model/mode preference now the agent's set is known.
        if (agent) {
          const prefs = agentPrefsOf(agent);
          const pm = startModel(agent, meta);
          if (pm && pm !== meta.currentModelId) client.current?.setModel(pm);
          const pd = prefs.mode;
          if (pd && pd !== meta.currentModeId && meta.modes.some((m) => m.id === pd)) client.current?.setMode(pd);
          for (const o of meta.options ?? []) {
            const p = prefs.opts?.[o.id];
            if (p && p !== o.currentId && o.values.some((v) => v.id === p)) client.current?.setOption(o.id, p);
          }
        }
      },
      // The server's authoritative bind result. The chips render optimistic client
      // state — this reconciles them against what the session ACTUALLY bound, so a
      // "workspace shown but agent never got it" mismatch can't ride silently.
      onBoundState: (agentId, cwd, agentActive, healed, switched) => {
        let st = useLiveStore.getState();
        if (agentId !== st.boundAgent) {
          // A bind the SERVER chose (calling "Elon" / "Octocat" switches the
          // call to Cursor / Copilot): adopt it so the chips follow the agent
          // actually answering. Anything else is a stale echo of a superseded
          // client bind and is discarded.
          if (!switched) return;
          setConversationBind(chatId, agentId);
          st = useLiveStore.getState();
        }
        // The bound echo proves THIS session is live — re-announce shares
        // here too, so ordering never depends on onOpen alone. Idempotent:
        // the server just sets the flags true again.
        for (const a of shareReannounce(st)) client.current?.control(a);
        if (agentId && agentActive) { cwdHealTried.current = false; }
        // Server has a folder the client doesn't (e.g. restored from a prior bind) —
        // adopt it so the chip shows the truth.
        if (cwd && cwd !== st.boundCwd) {
          // The server healed a saved folder that no longer exists into the working
          // folder: say it once, and drop the dead path from the recents so the
          // folder menu stops offering a place that isn't there.
          if (healed) {
            if (st.boundCwd) useSessionPrefs.setState({ recentFolders: recentFolders().filter((f) => f !== st.boundCwd) });
            toast("That folder no longer exists — using your working folder instead.", "info");
          }
          setConversationFolder(chatId, cwd);
          return;
        }
        // Client has a folder the server didn't apply (a dropped/raced bind):
        // re-push once, then surface instead of looping.
        if (agentId && st.boundCwd && !cwd) {
          if (!cwdHealTried.current) { cwdHealTried.current = true; client.current?.bind(agentId, st.boundCwd); return; }
          set({ error: `${agentLabel(agentId)} didn't get the project folder. Pick it again from the top bar.`, agentConnecting: false });
        }
      },
      onSse: (e, turnless) => {
        // Also clear agentConnecting — a server-sent agent-start failure would
        // otherwise leave the lobby's "Connecting to <agent>…" selects stuck.
        if (e.type === "error") {
          set({ error: e.message, errorCode: e.code, agentConnecting: false });
          turnOpen.current = false;
          watchBusyRef.current = false;
          serverSpeakerName.current = null;
          // Ends the reply too when no done follows (an agent that failed to start).
          engine.current?.endAgentTurn();
          // Voice-first users hear the failure/recovery — speak the whole thing
          // (capped), not just the first sentence, so a "…say that again." tail isn't lost.
          if (e.message) engine.current?.say(e.message.slice(0, 200));
          return;
        }
        // Warm-up done → drop the "Warming up…" spinner; the first turn is now hot.
        // Any other status is a one-off notice (local fallback, compact-mode
        // small context): show it, never bury it silently.
        if (e.type === "status") {
          if (e.text === "ready") set({ warming: false });
          else if (e.text) toast(e.text);
          return;
        }
        // Out-of-band spoken status/filler (long-work cues): voice it, never persist
        // or reveal it in the transcript — it isn't part of the reply.
        if (e.type === "say") { engine.current?.say(e.text); return; }
        // A mood tag: the orb wears it, the words never carry it.
        if (e.type === "mood") { set({ mood: e.mood }); return; }
        // Prose text drives the VOICE only; the chat transcript is filled word-by-word
        // as each chunk is spoken (onAgentText), NOT from the generated stream (which
        // races ahead) — so an interrupt leaves the panel showing only what was said.
        // A typed-only call has no voice to pace it: the text is written as it arrives.
        if (e.type === "text_delta") {
          if (!e.text) return;
          const prevId = assistantId.current;
          target(turnless);
          // A NEW server-initiated bubble (a watch remark) must start from an
          // empty reveal accumulator: otherwise the prior remark's sentences
          // are prefixed to this one and several remarks merge into one bubble.
          if (assistantId.current !== prevId) resetTranscript();
          if (watchBusyRef.current && !watchCommentAtRef.current) watchCommentAtRef.current = Date.now();
          if (serverSpeakerName.current && assistantId.current) {
            chatStore.setSpeakerName(chatId, assistantId.current, serverSpeakerName.current);
            serverSpeakerName.current = null;
          }
          if (engine.current) engine.current.feedAgentDelta(e.text);
          else { textBuf.current += e.text; chatStore.liveText(chatId, assistantId.current!, textBuf.current); }
          return;
        }
        // Reasoning streams into the transcript's work block (interleaved with tools).
        // A watch-together check's reasoning stays out of Activity: quiet checks must
        // leave no bubble, and a spoken comment needs only its words.
        if (e.type === "reasoning_delta") {
          if (watchBusyRef.current) return;
          closeSpokenSegment(); chatStore.liveReason(chatId, target(turnless), e.text); return;
        }
        if (e.type === "done") {
          set({ toolStatus: "" });
          turnOpen.current = false;
          watchBusyRef.current = false;
          serverSpeakerName.current = null;
          engine.current?.endAgentTurn();
          // A long-running turn finished while you were in another app; quick
          // answers don't notify. Main shows it only if unfocused.
          if (turnStartedAt.current && Date.now() - turnStartedAt.current > 5000) {
            notifyDesktop(agentLabel(useLiveStore.getState().boundAgent), "Finished and ready when you are.");
          }
          turnStartedAt.current = 0;
          // Finish the spoken turn but KEEP assistantId pointing at it, so the
          // voice still revealing its last words (done can outrun the TTS queue)
          // has a message to print into. A server-initiated turn marks its
          // message finished instead of releasing it: the next server event
          // opens a fresh one (placeTurn), so trailing words never reopen a
          // finished bubble as if it were a new remark.
          if (assistantId.current) {
            chatStore.liveFinish(chatId, assistantId.current);
            chatStore.dropEmpty(chatId, assistantId.current);
          }
          if (turnless) serverTurnDone.current = true;
          // A text-only call has no voice loop: the OS voice reads the finished
          // reply aloud (zero download), when the toggle is on.
          if (useLiveStore.getState().textOnly && useLiveStore.getState().browserVoice && textBuf.current.trim()) {
            speakBrowserReply(textBuf.current, { lang: loadPipelineConfig().language });
          }
          return;
        }
        // Show tool activity LIVE — the moment it starts — so the user gets a real
        // cue (transcript chip + the "Searching the web…" subtitle) WHILE it runs,
        // not bundled in after the answer. toolStatus drives the in-call status line.
        if (e.type === "tool_start") {
          engine.current?.endAgentStep();
          closeSpokenSegment(); // don't let the pre-tool text re-emit after the tool part
          set({ toolStatus: toolActive(e.tool, e.summary) });
          if (!watchBusyRef.current) chatStore.liveEvent(chatId, target(turnless), e);
          return;
        }
        if (e.type === "tool_done") {
          set({ toolStatus: "" });
          if (assistantId.current && !watchBusyRef.current) chatStore.liveEvent(chatId, assistantId.current, e);
          return;
        }
        // A file delivered by a tool: a visible clickable link/card in the
        // reply itself, outside the folded work block — every line, every
        // character. Never voiced (not a text_delta).
        if (e.type === "file_link") {
          chatStore.liveEvent(chatId, target(turnless), e);
          // The file browser, if it is open, lists the folder this just landed in.
          void qc.invalidateQueries({ queryKey: ["files"] });
          return;
        }
        // Rich ACP tool calls (coding agents): same live-cue treatment as
        // tool_start/tool_done, but the full call state flows to the transcript.
        if (e.type === "acp_tool_call") {
          engine.current?.endAgentStep();
          closeSpokenSegment();
          set({ toolStatus: `${kindMeta(e.call.kind).active}: ${e.call.title}` });
          if (!watchBusyRef.current) chatStore.liveEvent(chatId, target(turnless), e);
          return;
        }
        if (e.type === "acp_tool_update") {
          const s = e.delta.status;
          if (s === "completed" || s === "failed" || s === "canceled" || s === "rejected") set({ toolStatus: "" });
          if (assistantId.current && !watchBusyRef.current) chatStore.liveEvent(chatId, assistantId.current, e);
          return;
        }
        // Live terminal output from a client-hosted ACP terminal → per-terminal
        // buffer in the live store (ToolCallCard renders it inside the call).
        if (e.type === "term_output") { useLiveStore.getState().termAppend(e.terminalId, e.chunk, e.truncated); return; }
        if (e.type === "term_exit") { useLiveStore.getState().termExit(e.terminalId, e.exitCode ?? null); return; }
        // The agent's working plan (ACP plan updates / update_todos tool). Kept
        // across turns — plans span them; the server sends [] on plan_removed,
        // and teardown clears the store.
        if (e.type === "todos") { set({ todos: e.items }); return; }
        // Context/cost from the latest turn (ACP usage_update or the built-in
        // brain's own accounting).
        if (e.type === "usage") { set({ usage: { contextTokens: e.contextTokens, outputTokens: e.outputTokens, contextSize: e.contextSize, costUsd: e.costUsd } }); return; }
      },
      onNeedFrame: async (reqId, source) => {
        const st = useLiveStore.getState();
        // The server names the source when it is gathering every active share
        // for a turn. Fall back to the old camera-first pick when it doesn't.
        const src = source === "screen" ? (st.screenOn ? screenRef.current : null)
          : source === "camera" ? (st.cameraOn ? camRef.current : null)
          : st.cameraOn ? camRef.current : st.screenOn ? screenRef.current : null;
        if (!src) { client.current?.frameResponse(reqId, true); return; }
        let jpeg: Awaited<ReturnType<typeof src.captureHiRes>>;
        // A screen's small text needs more pixels than a face does; the camera
        // keeps its 1280.
        const size = source === "screen" || (!source && st.screenOn && !st.cameraOn) ? 2000 : 1280;
        try { jpeg = await src.captureHiRes(size); }
        catch { client.current?.frameResponse(reqId, true); return; } // answer now, not at the server's timeout
        client.current?.frameResponse(reqId);   // server arms for the look frame FIRST
        if (jpeg) client.current?.sendFrame(jpeg);
      },
      // OS bridge (clipboard / open_url / the device), run through the Electron
      // main process. On the web build there's no bridge, so we answer instantly
      // (no dead air).
      onToolBridge: async (reqId, op, arg) => {
        const api = (window as unknown as { openlive?: { bridge?: (op: string, arg?: string) => Promise<string>; flow?: { device?: (fn: string, args: unknown) => Promise<{ ok: true; value: unknown } | { ok: false; error: string }> } } }).openlive;
        try {
          // One perception or control call into the addon, in the envelope the
          // server's device port reads. The server answers the camera itself.
          if (op === "flow_device") {
            if (!api?.flow?.device) { client.current?.toolBridgeResult(reqId, JSON.stringify({ error: "That's only available in the Imperial Daily desktop app." })); return; }
            const { fn, args } = JSON.parse(arg ?? "{}") as { fn?: string; args?: unknown };
            const r = await api.flow.device(fn ?? "", args ?? {});
            client.current?.toolBridgeResult(reqId, JSON.stringify(r.ok ? { value: r.value } : { error: r.error }));
            return;
          }
          if (!api?.bridge) { client.current?.toolBridgeResult(reqId, "That's only available in the Imperial Daily desktop app."); return; }
          client.current?.toolBridgeResult(reqId, await api.bridge(op, arg));
        } catch (e: any) { client.current?.toolBridgeResult(reqId, `Couldn't do that: ${String(e?.message ?? e)}`); }
      },
    });
    client.current = c;
    activeLiveClient = c;
    c.connect(chatId);
    onPageHide.current = () => teardown("window_closed");
    window.addEventListener("pagehide", onPageHide.current);
    return c;
  }, [chatId, set, teardown, closeSpokenSegment, markReady]);

  // Pre-call: connect a bound agent (with a project folder) so it reports its
  // models/modes into the lobby BEFORE the call starts. No-op for the built-in
  // assistant (its models come from the provider API) or if already connected.
  const prewarm = useCallback(() => {
    const st = useLiveStore.getState();
    if (!st.boundAgent || !st.boundCwd || client.current) return;
    tornDown.current = false;
    set({ agentConnecting: true, agentMeta: null, error: undefined });
    try { ensureClient(); } catch (e: any) { set({ agentConnecting: false, error: `Couldn't connect to ${st.boundAgent}: ${String(e?.message ?? e)}` }); }
  }, [set, ensureClient]);

  const start = useCallback(async () => {
    // One call at a time: a second start (a double-tap, a dial racing the
    // lobby's Start) would open a second engine on the same mic and every
    // word would arrive twice. `active` flips synchronously below, before
    // the first await, and a failed start tears down (active false), so a
    // retry still gets through.
    if (useLiveStore.getState().active) return;
    tornDown.current = false;
    // Counts already made in the lobby (a camera left on) stay: they are part of this call.
    fact.current.startedAt = performance.now();
    fact.current.mark = perf.mark();
    // NOTE: boundAgent/boundCwd/agentMeta are deliberately NOT touched here. The
    // store is already synced per-conversation (the chatId effect below), and
    // re-reading the saved picks at Start raced it: a pick saved under another chatId
    // clobbered the store with "", the change-effect re-bound with no folder, and
    // the agent silently fell back — folder chip full, session empty.
    // The roster starts from the selected line's operator — never Alice by
    // default on someone else's line (her face would hold the orb while the
    // host is thinking). Alice joins only when explicitly added.
    const picked = useLiveStore.getState();
    const host = picked.lines?.find((l) => l.id === picked.activeLine)?.operator ?? (picked.activeSpeaker !== "alice" ? picked.activeSpeaker : "alice");
    set({ error: undefined, phase: "connecting", active: true, textOnly: false, downloadPct: 0, userCaption: "", userPartial: false, agentCaption: "", agentCaptionAt: [], agentCaptionStart: 0, agentCaptionMs: 0, toolStatus: "", permission: null, participants: [host, ...picked.participants.filter((id) => id !== host && id !== "alice")], activeSpeaker: host });
    // Unlock audio NOW, synchronously inside the click gesture. iOS Safari blocks
    // AudioContext playback that starts after an await, so priming here (before the
    // model download) is what lets the agent's voice actually play on iPhone.
    if (!player.current) player.current = new AudioPlayer();
    player.current.resume();
    try {
      // 0. What this browser can actually do. Sierra-era browsers fail inside the
      //    worker with unreadable errors, so the gap is named before anything loads.
      const gaps = voiceGaps();
      if (gaps.length) throw new Error(voiceGapMessage(gaps));

      // 1. Models (download-on-demand, cached). Shows a progress bar the first time,
      //    and reloads if the pipeline config changed (e.g. a new Whisper size) so the
      //    warm worker doesn't keep serving the old weights.
      //    Dialing (New Call, a recent, the tray) IS the agreement, so the download
      //    happens inside the call it belongs to — there is no pre-call screen to ask in.
      if (!modelsMatchConfig()) { set({ phase: "loading" }); await loadModels((p) => set({ downloadPct: p.pct, downloadLoaded: p.loaded, downloadTotal: p.total, downloadModels: p.models }), "call_start", true); }
      if (tornDown.current) return;

      // 2. Mic: the device chosen when the engine opens it (for the call
      //    hands-free, for each hold in push to talk) + browser AEC (so the agent's
      //    own voice is cancelled from the mic and can't self-trigger barge-in).
      const openMic = () => openOwnMic(useLiveStore.getState().micId);

      // 3. Voice engine.
      const eng = new VoiceEngine({
        // Entering "listening" clears the previous answer's caption so the user
        // sees themselves (or "Listening…") the moment they start talking.
        onPhase: (p: EnginePhase) => set(p === "listening" ? { phase: p, agentCaption: "", agentCaptionAt: [], agentCaptionStart: 0, agentCaptionMs: 0, toolStatus: "" } : { phase: p }),
        // Pause the video playing in Chrome/Safari before she speaks, resume after.
        beforeSpeak: () => pauseVideoForSpeech(),
        afterSpeak: (immediate) => resumeVideoAfterSpeech(immediate),
        // While a video plays, the mic hears its soundtrack: buffer it for the
        // watch pacing instead of treating every sentence as a user turn. A
        // short line clearly meant for her still comes through as a turn.
        ambient: (text, isUser) => {
          // A held video is deliberately paused by the owner: no soundtrack is
          // playing, so every word the mic hears is the person talking to us.
          if (videoHeld()) return false;
          // Keep the watch gate on while WE hold the video paused for speech:
          // the room's TV or a second video keeps playing, and its audio must
          // not become a user turn just because our own pause stopped the
          // browser's video. A user-paused video still hears the person.
          const ours = mediaPausedForSpeech();
          if (!watchVideoRef.current.playing && !ours) return false;
          // The voiceprint says this is the enrolled user, not the video.
          if (isUser) return false;
          const st = useLiveStore.getState();
          const lineName = st.lines?.find((l) => l.id === st.activeLine)?.name ?? "";
          const names = [
            st.assistantName,
            lineName.split(/\s+/)[0]?.replace(/['’]s$/i, "") ?? "",
            ...st.cast.map((c) => c.name.split(/\s+/)[0] ?? ""),
          ].filter(Boolean);
          if (looksAddressed(text, names)) return false;
          // While she is speaking, a short interruption is the person taking
          // the floor back (a video's own "wait" stays rare; barge-in matters).
          if (ours && /^(?:wait|stop|no|hold on|hang on|actually|hey)\b/i.test(text.trim()) && text.trim().split(/\s+/).length <= 5) return false;
          return true;
        },
        onAmbientText: (text) => watchQueueRef.current(text),
        onPartial: (text) => {
          set({ userCaption: text, userPartial: true, warming: false });
          // Predictive warm-up: once the interim has a few words, let the
          // server pre-fetch recall/roster while the owner finishes speaking.
          const now = Date.now();
          if (text.split(/\s+/).filter(Boolean).length >= 4 && text !== lastPreview.current.text && now - lastPreview.current.at > 900) {
            lastPreview.current = { text, at: now };
            client.current?.preview(text);
          }
        },
        onUserText: (text, wordsAt, speaker, judged, aside) => void handleUserText(text, wordsAt, speaker, judged, aside),
        onSideTalk: (text, speaker, judged) => chatStore.aside(chatId, text, speaker, judged),
        // Mid-thought hold → "waiting for you… tap to send" affordance (null clears it).
        onHold: (h) => set({ holdUntil: h?.until ?? null }),
        // A chunk just STARTED voicing. Drive TWO things from it: the composer
        // subtitle (rolling 3-4 word window — VoiceBar reads agentCaption) AND the
        // chat transcript, which types this chunk word-by-word in lockstep with the
        // audio so the panel shows exactly what's been said (honest on barge-in).
        onAgentText: (sentence, wordsAt, totalMs) => {
          const startedAt = performance.now();
          set({ agentCaption: sentence, agentCaptionAt: wordsAt, agentCaptionStart: startedAt, agentCaptionMs: totalMs ?? 0 });
          revealAt.current = wordsAt;
          revealStart.current = startedAt;
          const id = assistantId.current;
          // The previous chunk's audio has finished (this one is now playing) — commit
          // it into the current segment.
          if (curChunk.current) segText.current = segText.current ? `${segText.current} ${curChunk.current}` : curChunk.current;
          curChunk.current = sentence;
          stopReveal();
          if (!id) return;
          const words = captionWords(sentence);
          const base = segText.current;
          // Hidden or minimised window: rAF is frozen — write the whole chunk
          // at once instead of animating it.
          if (document.hidden) { chatStore.liveText(chatId, id, base ? `${base} ${sentence}` : sentence); return; }
          let lastIdx = 0; // only write to the store when a NEW word is revealed —
          // the rAF still paces the reveal, but the transcript re-renders at word
          // rate (~3-6/s) instead of 60fps for the whole time the agent speaks.
          const step = () => {
            if (id !== assistantId.current) return; // turn moved on
            const idx = Math.min(words.length, wordsHeard(revealAt.current, performance.now() - startedAt));
            if (idx !== lastIdx) {
              lastIdx = idx;
              const revealed = sentence.slice(0, words[idx - 1]![1]);
              chatStore.liveText(chatId, id, base ? `${base} ${revealed}` : revealed);
            }
            if (idx < words.length) revealRaf.current = requestAnimationFrame(step);
            else revealRaf.current = null;
          };
          step();
        },
        // The chunk on screen, timed on its audio now that more of it is in.
        onAgentTiming: (wordsAt, totalMs) => { set({ agentCaptionAt: wordsAt, ...(totalMs !== undefined ? { agentCaptionMs: totalMs } : {}) }); revealAt.current = wordsAt; },
        // Barge-in: cancel the server turn AND drop the stale caption immediately,
        // so interrupting gives instant "I'm listening" feedback.
        onBargeIn: (spoken) => {
          fact.current.bargeIns++;
          client.current?.cancel(spoken);
          // Truncate the assistant node to what was actually spoken — the server
          // persists the same cutoff, so the panel and the saved history agree.
          // Stop the in-flight word reveal and snap the transcript to `spoken`
          // (the engine's authoritative, sentence-granular cutoff).
          stopReveal();
          set({ toolStatus: "" });
          // Reveal the chunk to the word voiced at the cut, as the engine cut `spoken`,
          // and stop there.
          if (curChunk.current) {
            const said = heardText(curChunk.current, revealAt.current, performance.now() - revealStart.current);
            segText.current = segText.current ? `${segText.current} ${said}` : said;
            if (assistantId.current) chatStore.liveText(chatId, assistantId.current, segText.current);
          }
          curChunk.current = null;
          // Clear any pending permission chip — the server cancels the ask on
          // barge-in, so a lingering approve/deny would just no-op if tapped.
          set({ agentCaption: "", agentCaptionAt: [], agentCaptionStart: 0, agentCaptionMs: 0, userCaption: "", userPartial: false, permission: null });
        },
        // While a permission ask OR an elicitation is pending, the user's speech IS
        // the answer — never a barge-in. Barging there cancelled the very ask being
        // answered. handleUserText routes the utterance to whichever modal is open
        // (yes/no for permission, form-fill for elicitation) — fully hands-free.
        holdBargeIn: () => { const s = useLiveStore.getState(); return !!s.permission || !!s.elicitation; },
        answersAsk: (text) => !!useLiveStore.getState().permission && !!classifyYesNo(text),
        // The chosen mic can come back later; the call needs one now. Remember
        // which, so a later devicechange can return to it if it reappears.
        onMicLost: () => { void fallBackMicRef.current(); },
      }, player.current ?? undefined);
      engine.current = eng;
      // Give the engine the current speaker's card voice before the first turn:
      // the thinking "Hmm…" and first listening cue must never fall back to the
      // user's global clone (SpaceX Free) and sound like a man while Alice thinks.
      {
        const st0 = useLiveStore.getState();
        const boundCard = st0.boundAgent ? st0.cast.find((c) => c.id === st0.boundAgent) : undefined;
        const leadOp = st0.lines?.find((l) => l.id === st0.activeLine)?.operator ?? st0.participants[0] ?? st0.activeSpeaker ?? "alice";
        const leadCard = boundCard ?? st0.cast.find((c) => c.id === leadOp);
        const sel = resolveSpeakerVoice(leadCard?.ttsVoice ?? (leadOp === "alice" || !leadCard ? "af_heart" : leadCard.ttsVoice), leadCard?.ttsEngine, leadCard?.ttsSpeed);
        if (sel) eng.setReplyVoice(sel);
      }
      // How you talk is shared with Flow and Dictate: push to talk shuts the gate between holds.
      eng.setGate(useLiveStore.getState().talk.mode === "ptt");
      await eng.start(openMic);
      // The call was ended while the mic was opening: the engine just started
      // listening for a call that no longer exists, and nothing else would ever
      // stop it. Close it here, or its turns keep arriving with no UI and a
      // mute that only reaches the visible engine.
      if (tornDown.current) { try { eng.stop(); } catch { /* */ } if (engine.current === eng) engine.current = null; return; }

      // 4. Socket — reuse the pre-call agent connection if the lobby already opened
      //    it (prewarm), otherwise open it now. The voice engine above drives turns
      //    over whichever connection; a pre-connected agent means Start is instant.
      if (!client.current) set({ phase: "connecting" });
      const c = ensureClient();
      fact.current.startResult = "ok";
      if (c.ready) { set({ phase: eng.currentPhase(), warming: false, error: undefined }); markReady(); } // already connected in the lobby
      await refreshDevices();
    } catch (e: any) {
      const denied = e?.name === "NotAllowedError" || e?.name === "SecurityError";
      fact.current.startResult = denied ? "mic_denied" : "start_failed";
      // The voice engines' own failure already carries a sentence saying what
      // to do (reload when the bundle is stale, retry when the worker crashed).
      const reload = e instanceof VoiceEngineUnavailable && e.reload;
      set({
        error: denied ? `${MIC_COPY.noOpen}. ${MIC_COPY.noOpenDetail}`
          : e instanceof VoiceEngineUnavailable ? e.message
          : `Couldn't start live mode: ${String(e?.message ?? e)}`,
        ...(reload ? { errorReload: true } : {}),
      });
      teardown("start_failed");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chatId, set, teardown, ensureClient, markReady]);

  // The call without its voice: the same conversation socket and typed composer,
  // no models, no mic, no speech. Offered when the voice loop cannot run (an old
  // browser, a failed download, a denied mic), so the website still answers.
  const startTextOnly = useCallback(() => {
    tornDown.current = false;
    turnOpen.current = false;
    textBuf.current = "";
    // Her replies still come out loud where the browser can speak: a typed-only
    // call is a conversation you can READ and HEAR, never a silent one.
    const speak = browserVoiceAvailable();
    set({ error: undefined, phase: "connecting", active: true, textOnly: true, warming: true, ...(speak ? { browserVoice: true } : {}) });
    try {
      ensureClient();
      markReady();
    } catch (e: any) {
      set({ error: `Couldn't open the conversation: ${String(e?.message ?? e)}` });
      teardown("start_failed");
    }
  }, [set, teardown, ensureClient, markReady]);

  // Answer a bound agent's pending permission ask (chip tap or classified voice).
  const answerPermission = useCallback((optionId: string) => {
    const p = useLiveStore.getState().permission;
    if (!p) return;
    if (permReminder.current) { clearTimeout(permReminder.current); permReminder.current = null; }
    client.current?.permissionResponse(p.reqId, optionId);
    set({ permission: null });
  }, [set]);

  // Answer a pending elicitation (form submit / spoken or tapped Done / Cancel).
  const answerElicitation = useCallback((action: "accept" | "decline" | "cancel", content?: Record<string, unknown>) => {
    const e = useLiveStore.getState().elicitation;
    if (!e) return;
    client.current?.elicitationResponse(e.reqId, action, content);
    set({ elicitation: null });
  }, [set]);

  // Route a spoken utterance to whichever modal (permission / elicitation) is open:
  // classify yes/no for a permission, fill the form / match the option for an
  // elicitation, or a spoken nudge when it's ambiguous. Returns true if it consumed
  // the utterance.
  const answerModalByVoice = useCallback((text: string): boolean => {
    const modal = useLiveStore.getState();
    if (!modal.permission && !modal.elicitation) return false;
    set({ userCaption: "", userPartial: false });
    const t = text.toLowerCase();
    const pend = modal.permission;
    if (pend) {
      const yn = classifyYesNo(text);
      log.debug("live", `permission voice answer: "${text}" → ${yn ?? "ambiguous"}`);
      if (yn) {
        fact.current.permByVoice++;
        answerPermission(optionForVerdict(pend.options, yn));
      } else {
        engine.current?.say("Say yes to allow, or no to reject.");
      }
      return true;
    }
    const elicit = modal.elicitation!;
    if (elicit.mode === "url") {
      if (/\b(done|finished|all set|logged in|signed in|completed?)\b/.test(t)) answerElicitation("accept");
      else if (/\b(cancel|stop|never mind|give up|forget it)\b/.test(t)) answerElicitation("cancel");
      else engine.current?.say("Say done when you're finished, or cancel.");
      return true;
    }
    // Form mode — HANDS-FREE: the spoken answer fills the form. Match a listed option
    // if the schema has one (just say the choice), else drop the words into the first
    // free-text field. Touch still works too.
    if (/\b(cancel|stop|never mind|give up|forget it|decline)\b/.test(t)) { answerElicitation("decline"); return true; }
    const content = buildElicitationAnswer(elicit.schema, text.trim());
    if (content) answerElicitation("accept", content);
    else engine.current?.say("Say your answer, or say cancel.");
    return true;
  }, [set, answerPermission, answerElicitation]);

  // Publish the answer paths so the inline tool-card buttons and elicitation
  // card (rendered deep in the transcript, no prop thread) share the exact same
  // resolution as the overlay.
  useEffect(() => {
    useLiveStore.setState({ answerPermission, answerElicitation, interruptReply: () => engine.current?.dropReply(), sendParticipants: (ids: string[]) => client.current?.setParticipants(ids), sendLine: (id: string) => client.current?.setLine(id), hangUp: () => teardownRef.current("switched_chat") });
    // sendLine goes too: a stale one after hang-up made the Cast menu send a
    // line to a closed call instead of picking it locally, so no row switched.
    return () => { useLiveStore.setState({ answerPermission: undefined, answerElicitation: undefined, interruptReply: undefined, sendParticipants: undefined, sendLine: undefined, hangUp: undefined }); };
  }, [answerPermission, answerElicitation]);


  // Reflect this conversation's saved agent + project folder in the store when it
  // opens, so the pre-call pickers show the right values before the call starts.
  useEffect(() => { set({ boundAgent: readBind(chatId), boundCwd: readCwd(chatId), agentMeta: null }); }, [chatId, set]);

  // Push an agent OR folder change to the server whenever it flips during an active
  // call (the initial bind is also sent on socket open). Idle changes persist locally.
  useEffect(() => {
    if (!client.current?.ready) return;
    // A bound agent's models/modes are agent-specific — clear + re-fetch on a switch.
    set({ agentMeta: null, agentConnecting: !!boundAgent && !!boundCwd });
    client.current.bind(boundAgent, boundCwd);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [boundAgent, boundCwd]);

  // Once the cast loads (or the line changes), make sure the live engine knows
  // the current speaker's own voice even before their first speaker_changed.
  // A bound agent's card wins: its turns answer as that character and its
  // thinking cue must not borrow the line host's or the previous speaker's voice.
  useEffect(() => {
    const eng = engine.current;
    if (!eng) return;
    const st = useLiveStore.getState();
    const boundCard = boundAgent ? cast.find((c) => c.id === boundAgent) : undefined;
    const op = st.activeSpeaker || st.lines?.find((l) => l.id === activeLineId)?.operator || st.participants[0] || "alice";
    const card = boundCard ?? cast.find((c) => c.id === op);
    if (!card && op !== "alice") return;
    const sel = resolveSpeakerVoice(card?.ttsVoice ?? "af_heart", card?.ttsEngine, card?.ttsSpeed);
    if (sel && eng.currentPhase() !== "speaking") eng.setReplyVoice(sel);
  }, [cast, activeLineId, boundAgent]);

  // A completed user turn: attach the freshest camera frame, send the text, and
  // reflect the exchange in the chat store (so it renders + persists like typing).
  // `typed`: the images a typed turn carries (a typed turn never waits on a modal).
  const handleUserText = useCallback(async (text: string, wordsAt: number[], speaker?: string, judged?: string, aside?: boolean, typed?: TypedDraft["images"], pasted?: boolean) => {
    stopBrowserVoice(); // typing cuts her off, like a barge-in cuts the voice loop
    // A person just took a turn: watch remarks wait a full gap after it, so a
    // video resuming right after the answer does not trigger a duplicate.
    if (!aside) watchLastCommentRef.current = Date.now();
    // Choose the likely answerer's card voice before the frame awaits and the
    // thinking cue: a cast member named in the utterance wins (aliases
    // included), else a bound agent's card, else the engine keeps its current
    // voice. Without this the cue borrowed the previous speaker's or the
    // user's global clone voice (SpaceX Free's male clone) while Octocat thought.
    {
      const stVoice = useLiveStore.getState();
      const boundCard = stVoice.boundAgent ? stVoice.cast.find((c) => c.id === stVoice.boundAgent) : undefined;
      const onCall = new Set([...(stVoice.participants ?? []), ...(stVoice.boundAgent ? [stVoice.boundAgent] : [])]);
      const addressed = addressedCast(text, stVoice.cast.filter((c) => c.id !== stVoice.boundAgent && onCall.has(c.id)));
      const card = addressed ?? boundCard;
      if (card) {
        const sel = resolveSpeakerVoice(card.ttsVoice, card.ttsEngine, card.ttsSpeed);
        if (sel) engine.current?.setReplyVoice(sel);
      }
    }
    // One utterance, one turn: the same words arriving again within a breath is
    // the same speech delivered twice (the agent already has it, and the
    // Activity would print it twice) — drop the copy before it sends or shows.
    // Recorded synchronously, before the frame awaits below, so a concurrent
    // second delivery is caught too. A genuine repeat comes after the reply.
    const key = turnKey(text, typed ? typed.length : false);
    const now = Date.now();
    if (isRepeatTurn(lastTurn.current, key, now)) return;
    lastTurn.current = { key, at: now };
    // While a permission ask or an elicitation is pending, EVERY utterance is the
    // answer to that modal — NOTHING falls through to the agent as a prompt (a stray
    // "mmm" mid-approval must never become a coding turn).
    if (!typed && answerModalByVoice(text)) return;
    // What watching together has taught her: a reply soon after her remark
    // means it landed; "be quiet" means stop commenting on this video.
    if (!typed && !aside) {
      if (watchCommentAtRef.current && Date.now() - watchCommentAtRef.current < 8000) {
        watchProfileRef.current = noteWatchOutcome(watchProfileRef.current, "liked", watchCommentWordsRef.current);
        saveWatchProfile(watchProfileRef.current);
        watchCommentAtRef.current = 0;
      }
      if (isShush(text)) {
        watchProfileRef.current = noteWatchOutcome(watchProfileRef.current, "shushed", watchCommentWordsRef.current);
        saveWatchProfile(watchProfileRef.current);
      }
    }
    // Attach the freshest frame from every active visual source (camera + screen
    // can both be on), inline with the turn so the model sees exactly this moment.
    const st0 = useLiveStore.getState();
    const frames: { data: string; mime: string; source: "camera" | "screen" | "attachment"; phash?: string; motion?: boolean }[] = (typed ?? []).map((i) => ({ ...i, source: "attachment" }));
    if (st0.cameraOn && camRef.current) { const j = await camRef.current.captureFreshestHashed(); if (j) frames.push({ data: abToBase64(j.buf), mime: "image/jpeg", source: "camera", phash: j.phash }); }
    // The screen's two newest samples decide whether it's moving right now —
    // a video playing or a page scrolling — so the model is told "moving"
    // only when the pixels actually differed between them.
    if (st0.screenOn && screenRef.current) {
      const j = await screenRef.current.captureFreshestHashed();
      if (j) frames.push({ data: abToBase64(j.buf), mime: "image/jpeg", source: "screen", phash: j.phash, ...(screenRef.current.recentMotion() ? { motion: true } : {}) });
    }
    // Ended while the frames were grabbed: no turn, or it opens a reply nothing ends.
    if (tornDown.current) return;
    if (typed) fact.current.typedTurns++;
    // The owner's own words command the video: hold it before the reply, or
    // release the hold and play on explicit request. Applies to every character.
    const intent = watchIntentFor(text, videoHeld());
    if (intent === "hold") void holdVideo();
    else if (intent === "play") void playVideo();
    telemetry.track("onboarding_step", { step: "first_call_turn" });
    client.current?.userText(text, frames, wordsAt, speaker, aside, !!typed, typed ? undefined : engine.current?.ownAudioEndedAt(), pasted, videoHeld() || intent === "hold", intent === "play");
    turnStartedAt.current = Date.now();
    turnOpen.current = true;
    textBuf.current = "";
    // A bound coding agent with its own card (Kiro) answers as that
    // character: their face holds the orb and their voice speaks the reply —
    // the same two facts a speaker_changed carries for a guest, set here
    // because a bound agent never sends one. No card: the host's face and
    // voice, named by the agent's label below.
    const bound = useLiveStore.getState().boundAgent;
    const boundCard = bound ? useLiveStore.getState().cast.find((c) => c.id === bound) : undefined;
    // A new turn can belong to anyone: the last guest's face and chip must not
    // hang over it until the next speaker_changed lands — or never, if this one
    // does not announce (a coding agent without a card, a server turn). Start
    // on the bound agent's card when there is one, else the host.
    const hostNow = useLiveStore.getState().lines?.find((l) => l.id === useLiveStore.getState().activeLine)?.operator ?? useLiveStore.getState().participants[0] ?? HOST_ID;
    set({ userCaption: "", userPartial: false, agentCaption: "", agentCaptionAt: [], agentCaptionStart: 0, agentCaptionMs: 0, activeSpeaker: boundCard?.id ?? hostNow });
    if (assistantId.current) chatStore.liveFinish(chatId, assistantId.current);
    serverTurn.current = null; // a server turn still open (greeting) ends at the user's line
    resetTranscript(); // new turn → the word reveal starts fresh (don't carry prior spoken text)
    // Your own lines carry your display name live too (another voice keeps
    // its voiceprint label, matching what the server stamps on reload).
    const ownName = !speaker || speaker === "you" ? useLiveStore.getState().displayName || undefined : undefined;
    assistantId.current = chatStore.liveUserTurn(chatId, text, wordsAt, speaker, judged, typed && { images: typed.map((i) => `data:${i.mime};base64,${i.data}`) }, ownName, pasted);
    // A bound coding agent answers every turn itself and never sends a speaker
    // change, so the live reply would sit unlabeled until a reload showed the
    // saved stamp. Name it now, the same label it is persisted under, and —
    // when the agent has a card — speak it in that card's voice: pendingVoice
    // was cleared as this turn opened, so this lands where onSpeaker would.
    if (bound) {
      chatStore.setSpeakerName(chatId, assistantId.current, agentLabel(bound));
    }
  }, [chatId, set, answerModalByVoice]);

  /** Ask the server for a watch-together commentary decision when the pacing
   *  gate says it is time (subject shift after the minimum gap, or max quiet).
   *  Only from a genuinely idle floor: a reply in progress is never cut. */
  const maybeWatchComment = useCallback(async () => {
    const v = watchVideoRef.current;
    // The owner is holding the video paused to discuss: nobody comments unprompted.
    if (videoHeld()) return;
    if (!v.playing || watchBusyRef.current || turnOpen.current || tornDown.current || !client.current?.ready) return;
    const p = watchProfileRef.current;
    if (p.muted) return;
    const phase = engine.current?.currentPhase() ?? useLiveStore.getState().phase;
    if (phase !== "idle" && phase !== "listening") return;
    const st = useLiveStore.getState();
    if (st.permission || st.elicitation) return;
    const text = watchBufRef.current.trim();
    const words = text ? text.split(/\s+/).filter(Boolean).length : 0;
    if (!watchLastCommentRef.current) watchLastCommentRef.current = Date.now();
    const now = Date.now();
    const reason = watchCommentReason({ playing: v.playing, words, now, lastCommentAt: watchLastCommentRef.current, subjectChanged: watchSubjectRef.current, minGapMs: p.minGapMs, maxQuietMs: p.maxQuietMs });
    if (!reason) return;
    const since = now - watchLastCommentRef.current;
    watchBusyRef.current = true;
    watchLastCommentRef.current = Date.now();
    watchSubjectRef.current = false;
    watchCommentWordsRef.current = text;
    watchBufRef.current = "";
    // Text only: the transcript is what she is watching; a screen frame would
    // push an already-tight context window over the edge.
    client.current.watchContext(text, undefined, since, reason, watchHints(p));
  }, []);
  watchEvaluateRef.current = maybeWatchComment;

  /** Ambient audio from a playing video: accumulate it and maybe comment. */
  const queueWatchAudio = useCallback((text: string) => {
    const clean = text.replace(/\s+/g, " ").trim();
    if (!clean) return;
    watchBufRef.current = `${watchBufRef.current} ${clean}`.trim().slice(-WATCH_BUFFER_CHARS);
    const next = trackSubject(watchTopicRef.current, clean);
    watchTopicRef.current = next.topic;
    if (next.changed) watchSubjectRef.current = true;
    if (!watchLastCommentRef.current) watchLastCommentRef.current = Date.now();
    void maybeWatchComment();
  }, [maybeWatchComment]);
  watchQueueRef.current = queueWatchAudio;

  // Poll whether a video is playing in Chrome/Safari while the call is live, so
  // the next mic transcript can be routed as video audio or as the person.
  useEffect(() => {
    if (!active) {
      watchVideoRef.current = { active: false, playing: false, url: "" };
      watchBufRef.current = ""; watchTopicRef.current = []; watchSubjectRef.current = false;
      watchLastCommentRef.current = 0; watchBusyRef.current = false;
      return;
    }
    let cancelled = false;
    // A new call starts unmuted: asking for quiet lasts for that video, not forever.
    watchProfileRef.current = forNewVideo(watchProfileRef.current);
    const tick = async () => {
      const st = await refreshMediaStatus().catch(() => ({ playing: false, active: false, url: "" }));
      if (cancelled) return;
      const prev = watchVideoRef.current;
      const now = Date.now();
      if (st.active || st.playing) {
        const switched = prev.active && !!st.url && !!prev.url && st.url !== prev.url;
        if (switched) watchProfileRef.current = forNewVideo(watchProfileRef.current);
        if (!prev.active || switched) {
          watchBufRef.current = "";
          watchTopicRef.current = [];
          watchSubjectRef.current = false;
          // A new video may be commented on sooner; the same video runs on the normal clock.
          watchLastCommentRef.current = switched ? now - (WATCH_MIN_GAP_MS - WATCH_SWITCH_GRACE_MS) : now;
        }
        watchVideoRef.current = { active: true, playing: st.playing, url: st.url || prev.url };
        if (st.playing) void watchEvaluateRef.current();
      } else {
        watchVideoRef.current = { active: false, playing: false, url: st.url || "" };
      }
    };
    void tick();
    const iv = setInterval(() => { void tick(); }, WATCH_POLL_MS);
    return () => { cancelled = true; clearInterval(iv); void releaseVideoHold(); };
  }, [active]);

  // Typed messages wait their turn: sent once the reply is over and the user is
  // not talking, a hold is not pending and no ask is open, one at a time. Typing
  // never cuts the mic or the voice; the queued bubble's "Send now" does, on purpose.
  useEffect(() => {
    let sending = false;
    const flush = (st: ReturnType<typeof useLiveStore.getState>) => {
      const eng = engine.current;
      const next = st.typedQueue[0];
      if (sending || !next || !client.current || st.phase !== "idle"
        || st.permission || st.elicitation || st.holdUntil || st.pttActive) return;
      // A typed-only call has no engine to open the turn or pace it: one answer at a time.
      if (st.textOnly) { if (turnOpen.current) return; }
      else if (!eng || eng.currentPhase() !== "idle" || !eng.openTurn(next.text)) return;
      sending = true;
      set({ typedQueue: useLiveStore.getState().typedQueue.filter((q) => q !== next) }); // openTurn just moved the store on
      sending = false;
      void handleUserText(next.text, [], undefined, undefined, false, next.images, next.pasted);
    };
    flush(useLiveStore.getState());
    return useLiveStore.subscribe(flush);
  }, [set, handleUserText]);

  const refreshDevices = useCallback(async () => {
    // Cached (from a prior session's Cache-API weights) counts as "downloaded" so
    // a call never re-asks after a refresh. If cached but the worker
    // isn't warm in THIS page, silently pre-load it in the background so hitting
    // start is instant — no visible progress bar (it reads from cache, fast).
    // Never mid-call: a reload replaces the worker and fails the call's STT and TTS.
    try {
      const devs = await navigator.mediaDevices.enumerateDevices();
      set({
        mics: micOptions(devs),
        cams: deviceOptions(devs, "videoinput"),
      });
    } catch { /* enumerate not available */ }
    const cached = await modelsCachedSettled();
    set({ modelsDownloaded: cached || modelsMatchConfig() });
    if (cached && !modelsMatchConfig() && !useLiveStore.getState().active) void loadModels(() => {}, "launch_warm").catch(() => {});
  }, [set]);

  // Unmounting the dock is what ends a call that no button ended: the chat was switched.
  const stop = useCallback((endedBy: CallEndedBy = "switched_chat") => teardown(endedBy), [teardown]);

  const toggleMute = useCallback(() => {
    const next = !useLiveStore.getState().muted;
    engine.current?.setMuted(next);
    set({ muted: next });
  }, [set]);


  // Change the mic — live if a call is active (rebuild the stream + VAD), else it
  // just applies on the next start. `id` "" = system default.
  const setMic = useCallback(async (id: string) => {
    // An explicit pick ends the wait for a lost mic: never override their choice.
    set({ micId: id || undefined, ...(id ? { lostMicId: null } : {}) });
    const eng = engine.current;
    if (!useLiveStore.getState().active || !eng) return;
    try {
      await eng.reopen();
    } catch (e) {
      set({ error: (e as Error)?.name === "NotAllowedError" ? `${MIC_COPY.noOpen}. Allow it for Imperial Daily, then pick the mic again.` : "Couldn't switch microphone." });
    }
  }, [set]);

  // Mic-loss fallback, rate-limited: a reopen that fails reports its own
  // failure, which would otherwise re-trigger the fallback in a tight loop of
  // fresh, undismissable toasts. At most one attempt per window; the visible
  // toast already says what happened. With a single mic there is nothing to
  // switch to, so it says the mic went away instead of claiming a switch.
  const fallBackMic = useCallback(async () => {
    const now = Date.now();
    if (now - micFailAt.current < 10_000) return;
    micFailAt.current = now;
    fact.current.micLost++;
    const st = useLiveStore.getState();
    if (st.micId) set({ lostMicId: st.micId });
    let single = false;
    try {
      const devs = await navigator.mediaDevices?.enumerateDevices() ?? [];
      single = devs.filter((d) => d.kind === "audioinput").length <= 1;
    } catch { /* assume a switch happened */ }
    toast(single ? MIC_COPY.lost : MIC_COPY.switched, "info");
    await setMic("");
  }, [set, setMic]);
  fallBackMicRef.current = fallBackMic;

  // Devices coming and going mid-call: refresh the pickers; a missing active
  // mic is re-checked after a beat (transient re-listings lie) before falling
  // back to the system default, and a lost mic that reappears takes the call
  // back — unless the user picked another mic since.
  useEffect(() => {
    const md = typeof navigator !== "undefined" ? navigator.mediaDevices : undefined;
    if (!md?.addEventListener) return;
    const onChange = async () => {
      await refreshDevices();
      const st = useLiveStore.getState();
      if (!st.active) return;
      // A lost mic came back and no other pick was made since: return to it.
      if (st.lostMicId && !st.micId) {
        try {
          const devs = await md.enumerateDevices();
          if (!micMissing(devs, st.lostMicId)) {
            const back = st.lostMicId;
            set({ lostMicId: null });
            toast(MIC_COPY.back, "info");
            await setMic(back);
            return;
          }
        } catch { /* enumerate unavailable */ }
      }
      if (!st.micId) return;
      if (await confirmMicGone(() => md.enumerateDevices(), st.micId)) {
        if (!useLiveStore.getState().active) return; // the call ended during the beat
        await fallBackMic();
      }
    };
    md.addEventListener("devicechange", onChange);
    return () => md.removeEventListener("devicechange", onChange);
  }, [refreshDevices, setMic, fallBackMic]);

  const setCam = useCallback(async (id: string) => {
    set({ camId: id });
    if (camRef.current && useLiveStore.getState().cameraOn) {
      camRef.current.stop();
      const c = new CameraCapture();
      camRef.current = c;
      try { await c.start(id); set({ cameraStream: c.getStream() ?? null }); }
      catch { camRef.current = null; set({ error: "Couldn't switch camera.", cameraStream: null }); }
    }
  }, [set]);

  // Background blur for the camera source: on → the model only sees the person
  // (sharp) with the ground blurred. Camera only — a screen share skips it.
  const toggleBlur = useCallback(() => {
    const next = !useLiveStore.getState().blurBg;
    set({ blurBg: next });
    camRef.current?.setBlur(next);
  }, [set]);

  const toggleCamera = useCallback(async () => {
    if (camBusy.current) return; // a previous toggle is still resolving — ignore the double-tap
    camBusy.current = true;
    try {
      const on = !useLiveStore.getState().cameraOn;
      if (on) {
        const camera = new CameraCapture();
        camRef.current = camera;
        try {
          await camera.start(useLiveStore.getState().camId);
          camera.setBlur(useLiveStore.getState().blurBg);
          await refreshDevices();
        } catch {
          try { camera.stop(); } catch { /* */ }
          camRef.current = null;
          fact.current.cameraFailed++;
          set({ error: "Camera access denied." });
          return;
        }
        featureUsed("n_camera_on");
        fact.current.camera = true;
        client.current?.control("camera_on");
        set({ error: undefined, cameraOn: true, cameraStream: camera.getStream() ?? null });
      } else {
        client.current?.control("camera_off");
        camRef.current?.stop();
        camRef.current = null;
        set({ cameraOn: false, cameraStream: null });
      }
    } finally { camBusy.current = false; }
  }, [set, refreshDevices]);

  // Share a screen/window — independent of the camera (both can be on). The
  // model sees the shared screen through the same inline-frame pipeline.
  const stopScreenShare = useCallback(() => {
    client.current?.control("screen_off");
    try { screenRef.current?.stop(); } catch { /* */ }
    screenRef.current = null;
    set({ screenOn: false, screenStream: null });
  }, [set]);

  const shareScreen = useCallback(async (sourceId?: string): Promise<boolean> => {
    if (isDesktop && sourceId) await chooseScreenSource(sourceId);
    // On the web we can't list sources: ask for a window (Chrome opens its
    // picker on the Window tab; Safari ignores the hint and asks its own
    // Allow prompt — choose "Allow to Share Window" there). The macOS system
    // screen picker can hide its Share button on an external display, so
    // window sharing is the one that works from a browser on every display.
    const surface = isDesktop ? undefined : "window" as const;
    const cap = new CameraCapture();
    screenRef.current = cap;
    try {
      await cap.startScreen(() => {
        if (screenRef.current !== cap) return;
        client.current?.control("screen_off");
        try { screenRef.current?.stop(); } catch { /* */ }
        screenRef.current = null;
        set({ screenOn: false, screenStream: null, sharedSourceId: null });
      }, surface);
    } catch (e) {
      try { cap.stop(); } catch { /* */ }
      screenRef.current = null;
      fact.current.screenFailed++;
      const reason = await screenFailure(e);
      set({ error: reason });
      if (reason === SCREEN_PERM_COPY) void openScreenSettings();
      return false;
    }
    featureUsed("n_screen_on");
    fact.current.screen = true;
    client.current?.control("screen_on");
    set({ error: undefined, screenOn: true, screenStream: cap.getStream() ?? null, sharedSourceId: sourceId ?? null });
    return true;
  }, [set]);

  // The Share button: stops a running share; otherwise opens the share menu
  // on desktop (our own list of screens/windows). In the browser there is no
  // list we can enumerate, so it goes straight to the browser's own picker —
  // one popup listing every screen, window and tab.
  const toggleScreen = useCallback(async () => {
    if (useLiveStore.getState().screenOn) {
      if (screenBusy.current) return;
      screenBusy.current = true;
      try { stopScreenShare(); } finally { screenBusy.current = false; }
      return;
    }
    if (!isDesktop) {
      if (screenBusy.current) return;
      screenBusy.current = true;
      try { await shareScreen(); } finally { screenBusy.current = false; }
      return;
    }
    set({ screenPickerOpen: !useLiveStore.getState().screenPickerOpen });
  }, [stopScreenShare, set, shareScreen]);

  // The chevron while sharing: open or close the list without touching the share.
  // On web, reopen the browser's picker to switch source.
  const openScreenMenu = useCallback(async () => {
    if (!isDesktop) {
      if (screenBusy.current) return;
      screenBusy.current = true;
      try {
        stopScreenShare();
        await shareScreen();
      } finally { screenBusy.current = false; }
      return;
    }
    set({ screenPickerOpen: !useLiveStore.getState().screenPickerOpen });
  }, [set, stopScreenShare, shareScreen]);

  // A pick from the list: share that screen/window, switching straight over
  // from a running share. The list closes first; a failure surfaces as before.
  const pickScreenSource = useCallback(async (id: string) => {
    set({ screenPickerOpen: false });
    if (screenBusy.current) return;
    screenBusy.current = true;
    try {
      if (useLiveStore.getState().screenOn) stopScreenShare();
      await shareScreen(id);
    } finally { screenBusy.current = false; }
  }, [shareScreen, stopScreenShare, set]);

  const getLevels = useCallback(() => ({ mic: engine.current?.micLevel() ?? 0, agent: engine.current?.agentLevel() ?? 0 }), []);
  // Per-frequency-band energy (0..1) of the live voice — drives the orb's real
  // reactive spectrum while you or the agent talk.
  const getBands = useCallback(() => ({ mic: engine.current?.micBands() ?? NO_BANDS, agent: engine.current?.agentBands() ?? NO_BANDS }), []);

  // "Send now": commit a held mid-thought utterance instead of waiting out the hold.
  const sendNow = useCallback(() => engine.current?.commitPending(), []);
  // A sentence the side talk check dropped, tapped in the transcript: sent after all.
  // Refused while the user talks: then it stays, back at the end.
  const sendAside = useCallback((id: string) => {
    const m = engine.current && chatStore.takeAside(chatId, id);
    if (m) featureUsed("n_send_aside");
    if (m && !engine.current!.sendAside(m.text, m.speaker, m.judged)) chatStore.aside(chatId, m.text, m.speaker, m.judged);
  }, [chatId]);
  // "Not for you" on a spoken turn: side talk in the judgment log, and the reply
  // to it cut when it is the one under way. The turn stays in the history the
  // agent keeps: taking it out would mean rewriting a saved conversation.
  const notForYou = useCallback((id: string) => {
    const r = chatStore.notForYou(chatId, id);
    if (r) featureUsed("n_not_for_you");
    if (r?.judged) labelJudgment(r.judged, "side");
    if (r?.last) engine.current?.dropReply();
  }, [chatId]);
  // Push-to-talk: hold = accumulate speech with auto end-of-turn suspended; release = the turn.
  // The microphone opens on the press and is taped from its first frame.
  const pttDown = useCallback(() => {
    const e = engine.current;
    if (!e || useLiveStore.getState().pttActive) return;
    e.beginPtt();
    fact.current.ptt = true;
    set({ pttActive: true });
  }, [set]);
  const pttUp = useCallback(() => { const e = engine.current; if (!e) return; set({ pttActive: false }); void e.endPtt(true); }, [set]);
  // A tap or a key on top: the hold's words go nowhere.
  const pttCancel = useCallback(() => { set({ pttActive: false }); engine.current?.dropPtt(); }, [set]);

  // The talk mode changed mid-call (Settings or the tray): the gate follows at
  // once, and a hold still down as push to talk goes ends as a release, its
  // words kept, since its key is no longer watched.
  useEffect(() => useLiveStore.subscribe((s, prev) => {
    if (s.talk.mode === prev.talk.mode) return;
    if (s.talk.mode !== "ptt" && s.pttActive) pttUp();
    engine.current?.setGate(s.talk.mode === "ptt");
  }), [pttUp]);

  return { start, startTextOnly, stop, prewarm, toggleMute, toggleCamera, toggleScreen, pickScreenSource, openScreenMenu, toggleBlur, getLevels, getBands, refreshDevices, setMic, setCam, answerPermission, sendNow, sendAside, notForYou, pttDown, pttUp, pttCancel };
}
