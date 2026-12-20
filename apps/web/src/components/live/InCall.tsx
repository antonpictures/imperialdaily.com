"use client";

import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { useShallow } from "zustand/react/shallow";
import { Mic, MicOff, Video, VideoOff, ScreenShare, ScreenShareOff, ChevronUp, PanelRightOpen, Hand, WandSparkles, Volume2, VolumeX, FolderOpen } from "lucide-react";
import { animate } from "motion/react";
import { EXIT, GENTLE, useMotionTokens } from "@/lib/motion";
import { useLiveStore, type LivePhase, type DeviceOpt } from "@/lib/live/liveStore";
import { useVoicePrefs } from "@/lib/prefs";
import { mergePipelineConfig } from "@/lib/live/pipelineConfig";
import { browserVoiceAvailable, primeBrowserVoice, stopBrowserVoice } from "@/lib/live/browserVoice";
import { browserListenAvailable, holdToTalk } from "@/lib/live/browserListen";
import { BACKGROUND_BLUR_ENABLED } from "@/lib/live/blur";
import { captionWindow } from "@/lib/live/voiceText";
import { agreeToDownload, declineDownload, downloadAsk, onDownloadAsk } from "@/lib/live/models";
import { aboutSize } from "@/lib/live/weights";
import { captionWords, wordsHeard } from "@companion/shared/speech/timing";
import { mouthSpans, timedWords } from "@companion/shared/speech/mouth";
import { useMemo } from "react";
import { useUi } from "@/lib/uiStore";
import { featureUsed } from "@/lib/featureUse";
import { Orb } from "./Orb";
import { OrbPiP } from "./OrbPiP";
import { CameraPiP } from "./CameraPiP";
import { ScreenTile } from "./ScreenTile";
import { FileNavigator } from "./FileNavigator";
import { EndCallButton } from "./EndCallButton";
import { HoldToSend } from "./HoldToSend";
import { HintChips } from "./HintChips";
import { TranscriptPanel } from "./TranscriptPanel";
import { TopBar } from "./TopBar";
import { DownloadOffer } from "./DownloadOffer";
import { ParticipantsBar } from "./ParticipantsBar";
import { ScreenPicker } from "./ScreenPicker";
import { AgentSelect } from "./AgentControls";
import { isPhoneBrowser } from "@/lib/phone";
import { isDesktop } from "@/lib/platform";
import { isTextTarget } from "@/lib/live/keyTargets";
import { cn } from "@/lib/cn";
import { menuItem, menuLabel, menuPanel, MenuCheck, useMenu, Button, Swap, Tooltip, notice } from "@/components/ui";

// The orb, its caption and the dock need about this much beside the Activity
// panel; a narrower window floats the panel over the stage instead.
const STAGE_MIN = 408;

const PHASE_LABEL: Record<LivePhase, string> = {
  off: "", connecting: "Connecting…", loading: "Preparing…", reconnecting: "Reconnecting…",
  idle: "Listening", listening: "Listening…", thinking: "Be quiet, I'm thinking…", speaking: "Speaking",
};

export interface InCallProps {
  chatId: string; phase: LivePhase; muted: boolean;
  cameraOn: boolean; screenOn: boolean; cameraStream: MediaStream | null; screenStream: MediaStream | null; error?: string;
  toggleMute: () => void;
  toggleCamera: () => void | Promise<void>; toggleScreen: () => void | Promise<void>;
  pickScreenSource?: (id: string) => void | Promise<void>;
  openScreenMenu?: () => void | Promise<void>;
  toggleBlur: () => void;
  setMic: (id: string) => void; setCam: (id: string) => void;
  getLevels: () => { mic: number; agent: number };
  getBands: () => { mic: number[]; agent: number[] };
  onEnd: () => void;
  sendNow: () => void;
  sendAside: (id: string) => void;
  notForYou: (id: string) => void;
  pttDown: () => void;
  pttUp: () => void;
}

export function InCall(props: InCallProps) {
  const { chatId, phase, muted, cameraOn, screenOn, cameraStream, screenStream, error,
    toggleMute, toggleCamera, toggleScreen, pickScreenSource, openScreenMenu, toggleBlur, setMic, setCam, getLevels, getBands, onEnd, sendNow, sendAside, notForYou, pttDown, pttUp } = props;
  // Narrow selector: the captions and the status line change many times a turn,
  // so only <Caption> subscribes to them; this re-renders for the dock's state.
  const { ptt, mics, cams, micId, camId, blurBg, textOnly, browserVoice } = useLiveStore(useShallow((s) => ({
    ptt: s.talk.mode === "ptt", mics: s.mics, cams: s.cams, micId: s.micId, camId: s.camId, blurBg: s.blurBg, textOnly: s.textOnly, browserVoice: s.browserVoice,
  })));
  const mood = useLiveStore((s) => s.mood);
  const filesOpen = useLiveStore((s) => s.filesOpen);
  const toggleFiles = () => useLiveStore.setState({ filesOpen: !useLiveStore.getState().filesOpen });
  // The floor-holder's portrait (if their card has one): the orb wears their
  // face while they speak, and the drawn face the rest of the time. The host
  // included: whoever leads the line (Alice by default, Radius on his) wears
  // their own face — Alice's card has none, so she stays the glass orb.
  const speakerCard = useLiveStore((s) => s.cast.find((c) => c.id === s.activeSpeaker) ?? null);
  const pickerOpen = useLiveStore((s) => s.screenPickerOpen);
  const shareRef = useRef<HTMLDivElement>(null);
  const speakerPortrait = speakerCard?.portrait ?? null;
  const speakerPortraits = speakerCard?.portraits ?? null;
  const warming = useLiveStore((s) => s.warming);
  // Whoever holds the floor wears their own face and thinking loop; the line's
  // operator is the character only for a speaker with no card of their own
  // (the owner) and before anyone speaks.
  const lineOperator = useLiveStore((s) => s.lines?.find((l) => l.id === s.activeLine)?.operator ?? null);
  // The floor-holder is known by id even before their card loads: a guest whose
  // card has not arrived yet must not borrow the line operator's face or
  // thinking loop (Cleopatra's face while Alice talks). The operator is the
  // fallback only for a speaker who is no character at all (the owner).
  const activeSpeakerId = useLiveStore((s) => s.activeSpeaker);
  const speakerIsCast = useLiveStore((s) => s.lines?.some((l) => l.operator === s.activeSpeaker) || s.participants.includes(s.activeSpeaker));
  const speakerCharacter = speakerCard?.id ?? (speakerIsCast ? activeSpeakerId : lineOperator) ?? null;
  const baseThinkingPortrait = useLiveStore((s) => {
    const active = s.cast.find((c) => c.id === s.activeSpeaker);
    if (active) return active.thinkingPortrait ?? null;
    // A character whose card is not loaded yet gets no thinking loop at all:
    // showing the operator's would put Cleopatra's face on Alice's turn.
    const isCast = s.lines?.some((l) => l.operator === s.activeSpeaker) || s.participants.includes(s.activeSpeaker);
    if (isCast) return null;
    const operator = s.lines?.find((l) => l.id === s.activeLine)?.operator;
    return (operator ? s.cast.find((c) => c.id === operator)?.thinkingPortrait : null) ?? null;
  });
  // During warm-up the orb may show a face while the engine loads: always the
  // character's own - its thinking GIF, else its portrait - never another's.
  const warmPortrait = useLiveStore((s) => {
    const operator = s.lines?.find((l) => l.id === s.activeLine)?.operator;
    const c = s.cast.find((x) => x.id === s.activeSpeaker) ?? s.cast.find((x) => x.id === operator);
    return c?.portrait ?? c?.portraits?.[0] ?? null;
  });
  const speakerThinkingPortrait = baseThinkingPortrait ?? (warming ? warmPortrait : null);
  const agentCaption = useLiveStore((s) => s.agentCaption);
  const agentCaptionAt = useLiveStore((s) => s.agentCaptionAt);
  const agentCaptionStart = useLiveStore((s) => s.agentCaptionStart);
  const agentCaptionMs = useLiveStore((s) => s.agentCaptionMs);
  const savedPipeline = useVoicePrefs((s) => s.pipeline);
  const lipsync = useMemo(() => (savedPipeline ? mergePipelineConfig(savedPipeline).lipsync : false), [savedPipeline]);
  const mouthSpansList = useMemo(() => {
    if (!lipsync || !agentCaption) return [];
    const finite = agentCaptionAt.filter((n) => Number.isFinite(n));
    if (finite.length < 2) return [];
    const endMs = agentCaptionMs > 0 ? agentCaptionMs : (finite.at(-1)! + 1000);
    return mouthSpans(timedWords(agentCaption, agentCaptionAt, endMs));
  }, [lipsync, agentCaption, agentCaptionAt, agentCaptionMs]);
  const root = useRef<HTMLDivElement>(null);
  const sharing = cameraOn || screenOn; // orb shrinks into the bar while a visual source is on

  const t = useMotionTokens();

  // Entrance: a gentle rise and settle when the call becomes active (skipped
  // under Reduce Motion, which leaves everything at its final state).
  useLayoutEffect(() => {
    const el = root.current;
    if (t.reduce || !el?.children.length) return;
    // The contents rise, never the page: a see-through page showed the home screen
    // under the call. A settled spring leaves `transform: none`, and a leftover
    // transform would re-anchor fixed menus inside them.
    const run = animate([...el.children], { opacity: [0, 1], y: [8, 0], scale: [0.985, 1] }, GENTLE);
    return () => run.stop();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the entrance plays on mount only
  }, []);

  // Exit: a quick settle-down before teardown so ending never feels like a cut.
  const handleEnd = async () => {
    const el = root.current;
    // Under glass the home comes back first, so this fade-out shows it.
    el?.removeAttribute("data-covering");
    if (el && !t.reduce) await animate(el, { opacity: 0, y: 6, scale: 0.99 }, EXIT);
    onEnd();
  };

  // Transcript sidebar: resizable width + open/closed, both remembered.
  // Push-to-talk in a light call, through the browser's own recognizer: hold
  // the mic, speak, release and the words go into the thread as a message.
  // Phones and browsers that cannot run the neural voice get this; a full voice
  // call keeps its real mute control instead.
  const [listening, setListening] = useState(false);
  const hold = useRef<{ finish: () => void; abort: () => void } | null>(null);
  const heardFinal = useRef(false);
  const sendHeard = (t: string) => {
    const text = t.trim();
    if (!text) return;
    const st = useLiveStore.getState();
    st.set({ typedQueue: [...st.typedQueue, { id: crypto.randomUUID(), text, images: [] }] });
  };
  const holdStart = () => {
    if (listening) return;
    // This press is the gesture: unlock the OS voice so the reply can be spoken.
    primeBrowserVoice();
    heardFinal.current = false;
    const h = holdToTalk((t, final) => {
      if (!t) return;
      if (final) { heardFinal.current = true; sendHeard(t); }
    });
    if (!h) return;
    hold.current = h;
    setListening(true);
  };
  const holdEnd = () => {
    if (!listening) return;
    hold.current?.finish(); // lets the recognizer settle its final words
    hold.current = null;
    setListening(false);
  };
  const panelOpen = useUi((s) => s.transcriptOpen);
  const setPanelOpen = (v: boolean | ((open: boolean) => boolean)) =>
    useUi.setState((s) => ({ transcriptOpen: typeof v === "function" ? v(s.transcriptOpen) : v }));
  const panelW = useUi((s) => s.transcriptWidth);
  const setPanelW = (w: number) => useUi.setState({ transcriptWidth: w });
  // The call's width, live through a resize, so the panel can float over a
  // stage that no longer has room beside it.
  const body = useRef<HTMLDivElement>(null);
  const [bodyW, setBodyW] = useState(Infinity);
  useLayoutEffect(() => {
    const el = body.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setBodyW(e!.contentRect.width));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const overlay = bodyW - panelW < STAGE_MIN && !isPhoneBrowser();

  // The orb takes the room its box has, up to that box's own design size (rem),
  // so a short or zoomed window shrinks it instead of letting it collide with the
  // lines under it. Measured before paint, so it never shows at a stale size.
  const orbBox = useRef<HTMLDivElement>(null);
  const [orbSize, setOrbSize] = useState(0);
  useLayoutEffect(() => {
    const el = orbBox.current;
    if (!el) return;
    setOrbSize(Math.min(el.clientWidth, el.clientHeight));
    const ro = new ResizeObserver(([e]) => setOrbSize(Math.floor(Math.min(e!.contentRect.width, e!.contentRect.height))));
    ro.observe(el);
    return () => ro.disconnect();
  }, [sharing]);

  // In-call keyboard shortcuts (Enter already belongs to hold-commit).
  // Skipped while Settings, a prompt or any modal is up, when typing or choosing
  // in a field, and when a modifier is involved, except ⌘E (end).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      const { permission, elicitation } = useLiveStore.getState();
      if (useUi.getState().settingsOpen || permission || elicitation || document.querySelector('[aria-modal="true"]') || isTextTarget(t)) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "e") { e.preventDefault(); featureUsed("n_call_shortcut"); handleEnd(); return; }
      if (e.metaKey || e.ctrlKey || e.altKey || e.repeat) return;
      switch (e.key) {
        case "m": case "M": toggleMute(); break;
        case "c": case "C": void toggleCamera(); break;
        case "b": case "B": if (BACKGROUND_BLUR_ENABLED) toggleBlur(); else return; break;
        case "s": case "S": void toggleScreen(); break;
        case "t": case "T": setPanelOpen((v) => !v); break;
        case "f": case "F": toggleFiles(); break;
        default: return;
      }
      featureUsed("n_call_shortcut");
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [toggleMute, toggleCamera, toggleScreen, toggleBlur]);

  // One dock, two homes: the desktop instance lives in the stage, the phone
  // instance under the composer. Same controls, one call.
  const renderDock = (tour: boolean) => (
          <div className="mt-auto flex w-full shrink-0 flex-col items-center gap-3 px-4 pb-[max(1.5rem,4.5vh,env(safe-area-inset-bottom))] pt-3">
          {/* Status pill (caption) while sharing, above the control bar
              so toggling a screen/camera share never resizes the bar itself.
              The face lives in the floating cluster now, not here. */}
          {sharing && (
            <div className="flex max-w-full items-center gap-2 rounded-full border border-hairline px-3 py-1.5 shadow-pop surface-float">
              <Caption phase={phase} pill />
              <HoldToSend sendNow={sendNow} compact />
            </div>
          )}

          {/* contextual hints — above the control bar, quiet, at most two chips */}
          <HintChips className="w-full empty:hidden" />

          {/* The dock: one capsule of equal controls, glass under the glass look and
              solid in flat. A stable width regardless of sharing. */}
          {/* Two rows, so a full call bar never crowds: who is on the call
              (and Add) above, the controls below. */}
          <div data-tour={tour ? "controls" : undefined} role="toolbar" aria-label="Call controls"
            className="relative flex max-w-full flex-col items-center gap-1.5 rounded-xl border border-hairline p-1.5 shadow-pop surface-float [&:has([role=menu])]:z-overlay">
            <div className="flex max-w-full items-center gap-1.5">
              <ParticipantsBar />
              {/* The call line is switchable mid-call, desktop and website
                  alike: who answers this thread, not a new conversation. */}
              <AgentSelect up />
            </div>
            <div className="flex max-w-full items-center gap-1.5">
            {/* A typed-only call has no mic, camera or screen: the OS voice toggle, then hanging up. */}
            {textOnly && browserListenAvailable() && (
              <IconBtn on={listening} label={listening ? "Listening\u2026 let go to send" : "Hold to talk"} onClick={() => {}}
                onPointerDown={holdStart} onPointerUp={holdEnd} onPointerLeave={holdEnd} onPointerCancel={holdEnd}
                icon={listening ? MicOff : Mic} />
            )}
            {textOnly && browserVoiceAvailable() && <IconBtn on={browserVoice} label={browserVoice ? "Browser voice: on" : "Browser voice: off"} onClick={() => { useLiveStore.getState().set({ browserVoice: !browserVoice }); if (browserVoice) stopBrowserVoice(); }} icon={browserVoice ? Volume2 : VolumeX} />}
            {!textOnly && (<>
            {ptt && <HoldToTalk down={pttDown} up={pttUp} />}
            <ControlWithMenu on={!muted} icon={muted ? MicOff : Mic} danger={muted} label={muted ? "Unmute" : "Mute"} keys="M" onClick={toggleMute}
              devices={mics} activeId={micId} onPick={setMic} kind="Microphone" />
            <ControlWithMenu on={cameraOn} icon={cameraOn ? Video : VideoOff} label={cameraOn ? "Turn camera off" : "Turn camera on"} keys="C" onClick={() => void toggleCamera()}
              devices={cams} activeId={camId} onPick={setCam} kind="Camera" />
            {BACKGROUND_BLUR_ENABLED && <IconBtn on={blurBg} label={blurBg ? "Blur background: on" : "Blur background: off"} keys="B" onClick={toggleBlur} icon={WandSparkles} />}
            <div ref={shareRef} className="relative flex items-center">
              <IconBtn on={screenOn} label={screenOn ? "Stop sharing screen" : "Share screen"} keys="S" onClick={() => void toggleScreen()}
                icon={screenOn ? ScreenShareOff : ScreenShare} menuOpen={isDesktop && !screenOn ? pickerOpen : undefined} />
              {isDesktop && screenOn && openScreenMenu && (
                <Tooltip label="Switch screen or window" className="-mr-1.5">
                  <button type="button" aria-haspopup="menu" aria-expanded={pickerOpen} aria-label="Switch screen or window"
                    onClick={() => void openScreenMenu()}
                    className="grid size-control-lg place-items-center rounded-full text-muted-foreground transition hover:text-foreground">
                    <ChevronUp className={cn("size-3.5 transition-transform duration-spring ease-spring", pickerOpen && "rotate-180")} />
                  </button>
                </Tooltip>
              )}
              {isDesktop && pickScreenSource && (
                <ScreenPicker rootRef={shareRef} onPick={(id) => void pickScreenSource(id)} />
              )}
            </div>
            <IconBtn on={filesOpen} label={filesOpen ? "Hide files" : "Files"} keys="F" onClick={toggleFiles} icon={FolderOpen} />
            <span aria-hidden className="mx-1 h-6 w-px bg-border-heavy" />
            </>)}
            <EndCallButton onEnd={handleEnd} />
            </div>
          </div>
          </div>
  );

  return (
    <div ref={root} data-covering="stage" className="fixed inset-0 z-stage flex flex-col bg-background">
      <TopBar />

      <div ref={body} className="relative flex min-h-0 flex-1 max-sm:flex-col">
        {/* stage — orb hero, floating tiles, control bar */}
        {/* The stage is a size container, so its secondary lines can give way to the
            orb by the stage's own height (not the window's) at any zoom. */}
        <main className="relative flex min-w-0 flex-1 flex-col items-center overflow-hidden [container:stage/size]">
          {/* Only the orb box shrinks; once it is gone the rest scrolls here, so it never reaches the dock. */}
          {!sharing && (
            <div className="openlive-scroll flex min-h-0 w-full flex-1 flex-col items-center justify-center-safe overflow-y-auto">
              <div ref={orbBox} className="flex min-h-0 w-[13.75rem] max-w-full shrink grow-0 basis-[13.75rem] items-center justify-center">
                {orbSize > 0 && <Orb phase={phase} mood={mood} getLevels={getLevels} getBands={getBands} size={orbSize} portrait={speakerPortrait} portraits={speakerPortraits} thinkingPortrait={speakerThinkingPortrait} warming={warming} mouthSpans={mouthSpansList} mouthStart={agentCaptionStart} lipSync={lipsync} character={speakerCharacter} />}
              </div>
              <Caption phase={phase} />
              {!textOnly && <div className="mt-3 min-h-[1.875rem] shrink-0"><HoldToSend sendNow={sendNow} /></div>}
            </div>
          )}

          {cameraOn && <CameraPiP stream={cameraStream} />}
          {screenOn && <ScreenTile stream={screenStream} />}
          {filesOpen && <FileNavigator />}

          {/* Sharing hides the hero, but the face stays: it floats top-right
              like the camera/screen tiles (draggable). The cast lives in the
              dock now, so guests can still be added mid-share. */}
          {sharing && (
            <OrbPiP phase={phase} mood={mood} getLevels={getLevels} getBands={getBands} portrait={speakerPortrait} portraits={speakerPortraits} thinkingPortrait={speakerThinkingPortrait} warming={warming} mouthSpans={mouthSpansList} mouthStart={agentCaptionStart} lipSync={lipsync} character={speakerCharacter} />
          )}

          <div className="absolute inset-x-0 top-3 z-20 mx-auto flex w-fit max-w-[min(28rem,calc(100%-7rem))] flex-col gap-2">
            {error && <p role="alert" className={notice("danger")}>{error}</p>}
            <CallDownloadAsk />
          </div>

          {!panelOpen && (
            <Tooltip label="Show activity" keys="T" className="animate-fade-in absolute right-3 top-3 z-20">
              <Button variant="secondary" icon size="md" onClick={() => setPanelOpen(true)} aria-label="Show activity">
                <PanelRightOpen />
              </Button>
            </Tooltip>
          )}

          <div className="[display:contents] max-sm:hidden">{renderDock(true)}</div>
        </main>

        {/* transcript sidebar — resizable + collapsible */}
        <TranscriptPanel open={panelOpen} chatId={chatId} width={Math.min(panelW, bodyW)} overlay={overlay} onResize={setPanelW} onClose={() => setPanelOpen(false)} onSendAside={sendAside} onNotForYou={notForYou} />
        <div className="hidden max-sm:block shrink-0 border-t border-hairline bg-background px-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-2">{renderDock(false)}</div>
      </div>

    </div>
  );
}

/** A download the call needs after a mid-call engine or language switch, or for
 *  Whisper standing in for a native engine. The call keeps what it has until yes. */
function CallDownloadAsk() {
  const ask = useSyncExternalStore(onDownloadAsk, downloadAsk, () => null);
  if (!ask) return null;
  return (
    <DownloadOffer title={`Download ${ask.name}?`} meanwhile={ask.meanwhile} files={ask.files} state={ask.state}
      yes="Download" onYes={() => void agreeToDownload()} onNo={declineDownload} className="shadow-pop" />
  );
}

/** The live words (yours while you speak, the agent's as it says them) and the
 *  status line: on the stage under the orb, or as one line in the sharing pill. */
function Caption({ phase, pill }: { phase: LivePhase; pill?: boolean }) {
  const { userCaption, userPartial, agentCaption, agentCaptionAt, agentCaptionStart, toolStatus, warming, pttActive, talk, downloadPct, downloadTotal, textOnly } = useLiveStore(useShallow((s) => ({
    userCaption: s.userCaption, userPartial: s.userPartial, agentCaption: s.agentCaption, agentCaptionAt: s.agentCaptionAt, agentCaptionStart: s.agentCaptionStart,
    toolStatus: s.toolStatus, warming: s.warming, pttActive: s.pttActive, talk: s.talk, downloadPct: s.downloadPct, downloadTotal: s.downloadTotal, textOnly: s.textOnly,
  })));
  const [agentWindow, setAgentWindow] = useState("");
  // Revealed word by word even when it all fits: "$1,200.50 on 2026-09-25" is
  // three words to read and four seconds to say. Before paint, so a new caption
  // never shows whole for a frame.
  useLayoutEffect(() => {
    const units = captionWords(agentCaption);
    let raf = 0;
    const tick = () => {
      const heard = wordsHeard(agentCaptionAt, performance.now() - agentCaptionStart);
      setAgentWindow(captionWindow(agentCaption, units, heard));
      if (heard < units.length) raf = requestAnimationFrame(tick);
    };
    tick();
    return () => cancelAnimationFrame(raf);
  }, [agentCaption, agentCaptionAt, agentCaptionStart]);

  // While a permission/elicitation modal is open, the user's speech is that modal's
  // answer — it's shown INSIDE the modal (ModalVoiceInput), so don't also echo the
  // interim caption here behind it ("taking my answer in the back").
  const modalOpen = useLiveStore((s) => !!s.permission || !!s.elicitation);

  // Just the WORDS — what you're saying (interim) or what the agent is saying. The
  // live state is shown ONCE, by the status label below (no duplicate "Listening").
  // Keyed per phrase, so each new one fades up in its place while its words fill in.
  const words = userPartial && userCaption
    ? (modalOpen ? null : <span key="you" className="animate-fade-in italic text-muted-foreground">{userCaption}</span>)
    : agentCaption
      ? <span key={agentCaptionStart} className="animate-fade-up inline-block font-medium text-foreground">{agentWindow || agentCaption}</span>
      : null;

  // Status line: a live tool cue while a tool runs, "Warming up…" right after
  // connecting (both blue shimmer), push-to-talk while held, what to hold while
  // push to talk waits for it, otherwise the phase label.
  const holdLabel = talk.keys.length ? `Hold ${talk.keys.join(" ")} to talk` : "Hold to talk";
  // The first visit downloads the voice models; a bare "Preparing…" for minutes
  // reads as a hang, so the bar's own numbers are shown while they load.
  const preparing = phase === "loading" && downloadPct > 0
    ? `Preparing voice · ${Math.round(downloadPct * 100)}%${downloadTotal ? ` of ${aboutSize(downloadTotal)}` : ""}`
    : null;
  const statusLabel = textOnly ? "Text chat" : pttActive ? "Listening, release to send" : toolStatus ? `${toolStatus}…` : warming ? "Warming up…"
    : talk.mode === "ptt" && phase === "idle" ? holdLabel : preparing ?? PHASE_LABEL[phase];
  const statusBusy = !!toolStatus || warming;

  if (pill) return (
    <span className="min-w-0 max-w-[16.25rem] truncate text-label" aria-live="polite">
      {words ?? <span className={cn(statusBusy ? "arc-shimmer font-medium" : "text-muted-foreground")}>{statusLabel}</span>}
    </span>
  );
  return (
    <>
      <p className="mt-8 min-h-7 max-w-xl shrink-0 overflow-hidden px-6 text-center text-title-lg leading-snug tracking-tight [@container_stage_(max-height:28rem)]:mt-3">{words}</p>
      <p className={cn("mt-1 text-label uppercase tracking-wide", statusBusy ? "arc-shimmer font-medium" : "text-faint")}>{statusLabel}</p>
    </>
  );
}

/** Push to talk on screen: held with the pointer, or with Space while it has
 *  focus. The only way to talk in push to talk where no key listener runs: the
 *  web build, or Linux without the input group. */
function HoldToTalk({ down, up }: { down: () => void; up: () => void }) {
  const held = useLiveStore((s) => s.pttActive);
  const key = useLiveStore((s) => s.talk.keys.join(" "));
  // Only a hold this button began is this button's to end: a release of the
  // global key is not.
  const mine = useRef(false);
  const press = () => { if (mine.current) return; mine.current = true; down(); };
  const release = () => { if (!mine.current) return; mine.current = false; up(); };
  return (
    <Tooltip label={key ? `Hold to talk, or hold ${key}` : "Hold to talk"}>
      <Button variant="ghost" icon size="lg" aria-label="Hold to talk" aria-pressed={held}
        onPointerDown={(e) => { e.currentTarget.setPointerCapture(e.pointerId); press(); }}
        onPointerUp={release} onPointerCancel={release} onBlur={release}
        onKeyDown={(e) => { if (e.key !== " ") return; e.preventDefault(); if (!e.repeat) press(); }}
        onKeyUp={(e) => { if (e.key !== " ") return; e.preventDefault(); release(); }}
        className={cn(held && "bg-foreground/10 text-foreground")}>
        <Hand />
      </Button>
    </Tooltip>
  );
}

function IconBtn({ on, label, keys, onClick, icon: Icon, danger, menuOpen, onPointerDown, onPointerUp, onPointerLeave, onPointerCancel }: {
  on: boolean; label: string; keys?: string; onClick: () => void; icon: typeof Mic; danger?: boolean;
  /** Set when the button opens a menu: marks it as the trigger the menu closes back to. */
  menuOpen?: boolean;
  onPointerDown?: () => void; onPointerUp?: () => void; onPointerLeave?: () => void; onPointerCancel?: () => void;
}) {
  return (
    <Tooltip label={label} keys={keys}>
      <Button variant="ghost" icon size="lg" onClick={onClick} aria-label={label} aria-pressed={on}
        {...(menuOpen !== undefined && { "aria-haspopup": "menu" as const, "aria-expanded": menuOpen })}
        {...(onPointerDown && { onPointerDown })} {...(onPointerUp && { onPointerUp })}
        {...(onPointerLeave && { onPointerLeave })} {...(onPointerCancel && { onPointerCancel })}
        className={cn(danger ? "bg-destructive/10 text-danger enabled:hover:text-danger" : on && "bg-foreground/10 text-foreground")}>
        <Swap id={Icon.displayName ?? String(on)}><Icon /></Swap>
      </Button>
    </Tooltip>
  );
}

function ControlWithMenu({ on, icon, label, keys, onClick, danger, devices, activeId, onPick, kind }: {
  on: boolean; icon: typeof Mic; label: string; keys: string; onClick: () => void; danger?: boolean;
  devices: DeviceOpt[]; activeId?: string; onPick: (id: string) => void; kind: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const { open, mounted, requestClose, toggle } = useMenu(ref, menuRef);
  return (
    <div ref={ref} className="relative flex items-center">
      <IconBtn on={on} label={label} keys={keys} onClick={onClick} icon={icon} danger={danger} />
      {devices.length > 0 && (
        // A full 44px target that also takes the dock's gap after it, so the
        // glyph sits as far from this control as from the next.
        <Tooltip label={`${kind} options`} className="-mr-1.5">
          <button type="button" onClick={toggle} aria-label={`${kind} options`} aria-haspopup="menu" aria-expanded={open}
            className="grid size-control-lg place-items-center rounded-full text-muted-foreground transition hover:text-foreground">
            <ChevronUp className={cn("size-3.5 transition-transform duration-spring ease-spring", open && "rotate-180")} />
          </button>
        </Tooltip>
      )}
      {mounted && (
        <div ref={menuRef} role="menu" aria-label={kind} className={cn("absolute bottom-full left-0 z-overlay mb-3 w-60 max-w-[calc(100vw-2rem)] overflow-hidden", menuPanel)}>
          <div aria-hidden className={menuLabel}>{kind}</div>
          {devices.map((d) => (
            <button key={d.id} role="menuitemradio" aria-checked={d.id === activeId} onClick={() => { onPick(d.id); requestClose(); }}
              className={cn(menuItem, "text-label", d.id === activeId ? "text-foreground" : "text-muted-foreground")}>
              <span className="min-w-0 flex-1 truncate">{d.label}</span>
              {d.id === activeId && <MenuCheck />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
