"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { cleanAssistantName, cleanDisplayName, guestDisplayName } from "@companion/shared";
import { useShallow } from "zustand/react/shallow";
import { useLiveStore } from "@/lib/live/liveStore";
import { useLiveSession } from "@/lib/live/useLiveSession";
import { useChatReadiness, type ChatReadiness } from "@/lib/live/chatReadiness";
import { Settings2, X, Phone } from "lucide-react";
import { OpenLiveOrb } from "@/components/OpenLiveOrb";
import { Button, Tooltip, notice } from "@/components/ui";
import { isMacDesktop } from "@/lib/platform";
import { cn } from "@/lib/cn";
import type { CallEndedBy } from "@/lib/live/callFact";
import { usePtt } from "@/lib/live/usePtt";
import { useFlowConfig } from "@/lib/flow/useFlowConfig";
import { keysListen, useFlowCapabilities } from "@/lib/flow/useCapabilities";
import { keyName } from "@/lib/flow/hotkey";
import { desktopPlatform } from "@/lib/platform";
import { isHosted } from "@/lib/hosted";
import { downloadUrl } from "@/lib/download";
import { isPhoneBrowser } from "@/lib/phone";
import { useUi } from "@/lib/uiStore";
import { api } from "@/lib/api";
import { chatStore } from "@/lib/chatStore";
import { InCall } from "./InCall";
import { PermissionPrompt } from "./AgentControls";
import { ElicitationPrompt } from "./ElicitationPrompt";
import { openliveBridge, setPanelCmdHandler } from "@/lib/live/panelBridge";
import { useHydrated } from "@/lib/useHydrated";
import { flattenHistory } from "@/lib/historyList";
import { appFirst, recentsTitle } from "@/lib/live/recents";
import { dialHistoryChat } from "@/lib/live/resumeHistory";
import { useHistoryOverrides } from "@/lib/historyOverrides";
import { usePendingDeletes } from "@/lib/deferredDelete";
import { CallRow } from "./CallRow";

// Hosts one live call: dialing lands straight in the full-screen in-call view.
// Before it starts, CallStage waits with the orb and names anything the call
// still needs as a banner — there is no pre-call setup screen.
export function LiveDock({ chatId, onExit }: { chatId: string; onExit: () => void }) {
  const { start, startTextOnly, stop, prewarm, toggleMute, toggleCamera, toggleScreen, pickScreenSource, openScreenMenu, toggleBlur, getLevels, getBands, refreshDevices, setMic, setCam, answerPermission, sendNow, sendAside, notForYou, pttDown, pttUp, pttCancel } = useLiveSession(chatId);
  // Narrow selector: this component must NOT subscribe to the hot per-chunk
  // fields (captions, toolStatus, todos, usage, terminals) — InCall and
  // TranscriptPanel own those. Whole-store destructuring made the entire call
  // UI re-render on every caption tick.
  const { active, phase, muted, cameraOn, screenOn, cameraStream, screenStream, error, errorReload, boundAgent, boundCwd } = useLiveStore(useShallow((s) => ({
    // A reply waiting on an ask is waiting on the user, once the question is voiced.
    active: s.active, phase: s.phase === "thinking" && (s.permission || s.elicitation) ? "idle" : s.phase,
    muted: s.muted, cameraOn: s.cameraOn, screenOn: s.screenOn, cameraStream: s.cameraStream, screenStream: s.screenStream,
    error: s.error, errorReload: s.errorReload, boundAgent: s.boundAgent, boundCwd: s.boundCwd,
  })));
  const openSettings = useUi((s) => s.openSettings);
  void openSettings;
  // Hosted = the public website. It has no pre-call setup and no push-to-talk:
  // hands-free is the only way to talk there.
  const hosted = isHosted();

  // How you talk is Flow's setting, shared by Flow, Dictate and calls. The key's
  // name is shown only where the key is listened to: not in the web build, and
  // not while the key listener is stopped or never allowed (Linux without the
  // input group), where the Hold to talk button is the way.
  const talk = useFlowConfig().config?.talk;
  const mode = hosted ? "handsFree" : talk?.mode ?? "handsFree";
  const pttKey = talk?.pttKey ?? "";
  const listening = keysListen(useFlowCapabilities().caps);
  useEffect(() => {
    const keys = pttKey && listening && openliveBridge()?.onPtt ? [keyName(pttKey, desktopPlatform)] : [];
    useLiveStore.setState({ talk: { mode, keys } });
  }, [mode, pttKey, listening]);
  // The global push-to-talk key, and Enter to send a held pause now.
  usePtt(active, { pttDown, pttUp, pttCancel, sendNow });

  useEffect(() => { void refreshDevices(); }, [refreshDevices]);
  // Preload a resumed conversation's transcript from the saved store.
  useEffect(() => { api.messages(chatId).then((m) => chatStore.preload(chatId, m as never)).catch(() => {}); }, [chatId]);
  useEffect(() => () => stop(), [stop]);

  // Only warm up an agent that can actually start. Prewarming an uninstalled or
  // signed-out agent spawns a binary that isn't there and dumps its raw failure
  // ("spawn hermes-acp ENOENT") onto the stage — next to the banner already
  // explaining the real problem. `undefined` while the probe is in flight means we
  // hold off one tick rather than spawn on a guess.
  const { data: agentRows } = useQuery({ queryKey: ["agents"], queryFn: api.agents, enabled: !!boundAgent });
  // The bundled cast (Alice + her desks) for the call's participant picker.
  const { data: castData } = useQuery({ queryKey: ["characters"], queryFn: () => api.characters(), retry: 1 });
  useEffect(() => {
    if (castData) useLiveStore.setState({ cast: castData.characters, castEnabled: castData.enabled, ...(castData.lines ? { lines: castData.lines } : {}) });
  }, [castData]);
  // Names for the transcript: yours (generated once as "Imperial Daily #n"
  // and saved, until you rename yourself) and hers (Settings → General).
  // On the public site the name comes from your session (anonymous id or
  // Google account), never the shared displayName setting — one value for
  // everybody there, so writing it would rename every visitor at once.
  const qc = useQueryClient();
  const { data: settingsData } = useQuery({ queryKey: ["settings"], queryFn: api.settings, retry: 1 });
  const { data: meData } = useQuery({ queryKey: ["me"], queryFn: () => fetch("/api/auth/me").then((r) => (r.ok ? r.json() : null)), retry: 1, enabled: hosted });
  useEffect(() => {
    if (hosted) {
      const nm = typeof meData?.name === "string" && meData.name ? meData.name : "Guest";
      useLiveStore.setState({ displayName: nm === "Guest" ? guestDisplayName() : nm, assistantName: "Alice" });
      return;
    }
    if (!settingsData) return;
    const rec = settingsData as Record<string, string>;
    const mine = cleanDisplayName(rec.displayName);
    useLiveStore.setState({ assistantName: cleanAssistantName(rec.assistantName) });
    if (mine) { useLiveStore.setState({ displayName: mine }); return; }
    const guest = guestDisplayName();
    useLiveStore.setState({ displayName: guest });
    void api.updateSettings({ displayName: guest })
      .then((s) => qc.setQueryData(["settings"], s))
      .catch(() => { /* the generated name still stamps this call's turns live */ });
  }, [settingsData, meData, qc, hosted]);
  const agentRow = boundAgent ? agentRows?.find((r) => r.id === boundAgent) : undefined;
  const agentReady = !!agentRow?.installed && agentRow.credState !== "login_required";

  // Connect a bound coding agent as soon as it has a project folder, so it
  // reports its models/modes into the call's top bar before the first turn (and
  // dialing is instant). No-op for the built-in assistant or once already connected.
  useEffect(() => { if (!active && boundAgent && boundCwd && agentReady) prewarm(); }, [active, boundAgent, boundCwd, agentReady, prewarm]);

  const end = (by: CallEndedBy = "end_button") => { stop(by); onExit(); };

  // Desktop: the call, for the orb to show while this window is minimised or
  // hidden, and the orb's mute / end back. End skips InCall's exit animation:
  // a hidden window runs no animation frames, so it would never finish.
  const ctl = useRef({ toggleMute, end }); ctl.current = { toggleMute, end };
  const startedAt = useRef(0);
  useEffect(() => {
    if (!active) return;
    startedAt.current = Date.now();
    setPanelCmdHandler((c) => { if (c.t === "mute") ctl.current.toggleMute(); else if (c.t === "end") ctl.current.end("orb_end"); });
    return () => { setPanelCmdHandler(null); openliveBridge()?.callState?.(null); };
  }, [active]);
  useEffect(() => {
    if (active) openliveBridge()?.callState?.({ muted, startedAt: startedAt.current });
  }, [active, muted]);
  // The stage reads this machine (cameras, WebGPU), which the server cannot, so a
  // chat reopened at launch mounts it just after hydration instead of mismatching.
  // Until then a bare surface covers the home, which would flash.
  const hydrated = useHydrated();

  // The waiting line (hosted only): the paper serves a few calls at once,
  // so a busy moment parks newcomers in line instead of piling on. First in
  // line connects; everyone else sees their number, their free turns left,
  // and the three doors (wait, bring a key, run it yourself). Local calls
  // always dial straight through.
  const [line, setLine] = useState<{ position: number; turnsLeft: number | null } | null>(null);
  const tryCall = useCallback(async () => {
    // A phone browser gets the light call: the on-device voice stack cannot
    // start reliably there (Safari's wasm worker dies after the 296 MB
    // download). Same conversation, typed, OS voice speaking, push-to-talk in.
    if (isPhoneBrowser()) { startTextOnly(); return; }
    if (!hosted) { start(); return; }
    try {
      const q = await fetch("/api/queue", { cache: "no-store" }).then((r) => (r.ok ? r.json() : null));
      if (!q || typeof q.position !== "number" || q.position <= 0) { setLine(null); start(); return; }
      await fetch("/api/queue", { method: "PUT" }).catch(() => {});
      setLine({ position: q.position, turnsLeft: typeof q.turnsLeft === "number" ? q.turnsLeft : null });
    } catch { start(); } // fail open: the agent caps absolutely, the line is courtesy
  }, [hosted, start]);
  useEffect(() => {
    if (!line || active) return;
    const t = setInterval(async () => {
      try {
        const q = await fetch("/api/queue", { cache: "no-store" }).then((r) => (r.ok ? r.json() : null));
        if (!q) return;
        if (typeof q.position === "number" && q.position <= 0) {
          clearInterval(t);
          setLine(null);
          void fetch("/api/queue", { method: "DELETE" }).catch(() => {});
          start();
        } else if (typeof q.position === "number") {
          setLine((s) => (s ? { ...s, position: q.position, turnsLeft: typeof q.turnsLeft === "number" ? q.turnsLeft : s.turnsLeft } : s));
        }
      } catch { /* next tick retries */ }
    }, 5000);
    return () => { clearInterval(t); void fetch("/api/queue", { method: "DELETE" }).catch(() => {}); };
  }, [line, active, start]);

  // One screen: opening the stage IS the call — no lobby, no Ready-to-call wait
  // on any profile. The first time, start() loads the voice models with
  // progress; after that it is instant.
  const autoStarted = useRef(false);
  useEffect(() => {
    if (active || autoStarted.current) return;
    autoStarted.current = true;
    void tryCall();
  }, [active, tryCall]);

  // Dialed (the phone home, History, the tray): start at once, always. Anything
  // the call still needs — a key, a download, a sign-in, a refused mic — is named
  // by CallStage's banner with its fix; it never routes through a setup screen.
  // The flag is dropped either way, so a later visit to an open conversation
  // waits on the stage instead of silently calling.
  const autoStart = useUi((s) => s.autoStart);
  const readiness = useChatReadiness();
  void readiness;
  useEffect(() => {
    if (hosted || !autoStart || active) return;
    useUi.setState({ autoStart: false });
    void start();
  }, [hosted, autoStart, active, start]);

  if (!hydrated) return <div data-covering="stage" className="fixed inset-0 z-stage bg-background" />;

  return (
    <>

      {!active && error && (
        <div data-covering="stage" className="fixed inset-0 z-stage grid place-items-center bg-background px-6 text-center">
          <div className="flex max-w-sm flex-col items-center gap-4">
            <p role="alert" className="text-body leading-relaxed text-muted-strong">{error}</p>
            <button type="button" className="rounded-full bg-call px-6 py-3 text-body font-semibold text-call-foreground" onClick={() => (errorReload ? window.location.reload() : void start())}>
              {errorReload ? "Reload" : "Try again"}
            </button>
            {/* The voice loop can fail where the conversation itself still works:
                an old browser, a slow download, a denied mic. Typing does not. */}
            <button type="button" className="rounded-full border border-border px-6 py-3 text-body font-medium" onClick={startTextOnly}>
              Chat without voice
            </button>
            <button type="button" className="text-label text-faint underline-offset-4 hover:underline" onClick={() => end()}>
              Back
            </button>
          </div>
        </div>
      )}

      {active && (
        <InCall chatId={chatId} phase={phase} muted={muted} cameraOn={cameraOn} screenOn={screenOn} pttDown={pttDown} pttUp={pttUp}
          cameraStream={cameraStream} screenStream={screenStream} error={error}
          toggleMute={toggleMute} toggleCamera={toggleCamera} toggleScreen={toggleScreen} pickScreenSource={pickScreenSource} openScreenMenu={openScreenMenu} toggleBlur={toggleBlur}
          setMic={(id) => void setMic(id)} setCam={setCam}
          getLevels={getLevels} getBands={getBands} onEnd={() => end()} sendNow={sendNow} sendAside={sendAside} notForYou={notForYou} />
      )}
      {active && <PermissionPrompt answerPermission={answerPermission} />}
      {active && <ElicitationPrompt />}
    </>
  );
}

/** The stage before a call starts: the orb, one Call button, and — instead of a
 *  setup screen — a banner naming the one thing the call still needs, with its
 *  fix, then the latest calls (a press dials one). Dialing lands here only for
 *  the instant start() takes (then InCall); a chat opened without dialing
 *  (restored at launch, a memory's thread) waits here until its Call press. A
 *  failed start leaves its error here too, with Try again — the call surface is
 *  the only surface. */
function CallStage({ readiness, error, onCall, onOpenSettings, onExit, line, onLeaveLine }: {
  readiness: ChatReadiness; error?: string; onCall: () => void; onOpenSettings: () => void; onExit: () => void;
  line?: { position: number; turnsLeft: number | null } | null; onLeaveLine?: () => void;
}) {
  const gap = readiness.loading ? null : readiness.gap;
  return (
    <div data-covering="stage" className="fixed inset-0 z-stage overflow-hidden bg-background">
      {/* thin drag strip, clear of the macOS traffic lights (top-left) */}
      <div aria-hidden className={cn("app-drag absolute right-0 top-0 h-12", isMacDesktop ? "left-traffic-lights" : "left-4")} />
      <div className="absolute right-3 top-3 z-10 flex items-center gap-1">
        <Tooltip label="Settings"><Button variant="ghost" size="sm" icon onClick={onOpenSettings} aria-label="Settings"><Settings2 /></Button></Tooltip>
        <Tooltip label="Back to home"><Button variant="ghost" size="sm" icon onClick={onExit} aria-label="Back to home"><X /></Button></Tooltip>
      </div>
      <div className="flex h-full flex-col items-center justify-center gap-6 px-6 pb-16">
        <OpenLiveOrb size={132} />
        {line ? (
          <LineUi line={line} onLeave={onLeaveLine} onOpenSettings={onOpenSettings} />
        ) : error ? (
          <div className="flex max-w-sm flex-col items-center gap-3 text-center">
            <p role="alert" className={cn(notice("danger"), "py-1.5")}>{error}</p>
            <Button variant="call" onClick={onCall}><Phone aria-hidden /> Try again</Button>
          </div>
        ) : (
          <Button variant="call" size="lg" className="min-w-[12.5rem]" onClick={onCall} disabled={readiness.loading}>
            <Phone aria-hidden /> {readiness.loading ? "Getting ready…" : "Call"}
          </Button>
        )}
        {gap && (
          <div className="flex max-w-[22rem] flex-col items-center gap-2 text-center">
            <p className={cn(notice("warning"), "py-1.5 font-medium")}>{readiness.tip}</p>
            <Button variant="secondary" size="sm" onClick={readiness.fix}>{readiness.label}</Button>
          </div>
        )}
        {!gap && !error && <p className="text-label text-faint">{readiness.loading ? "Getting ready…" : "Ready to call"}</p>}
        <StageRecents />
      </div>
    </div>
  );
}

/** The latest calls under the stage's Ready line, the way a phone lists them:
 *  the newest three, then more on request (the list scrolls). A press dials that
 *  conversation. Same rows, filter and hidden-session rules as Chat's home, so
 *  the two lists never disagree. */
function StageRecents() {
  const hiddenExternal = useUi((s) => s.hiddenExternal);
  const titles = useHistoryOverrides((st) => st.titles);
  const pendingDeletes = usePendingDeletes((st) => st.keys);
  // Already cached by Chat's home: the stage opens with its calls at once.
  const { data: workspaces = [] } = useQuery({ queryKey: ["history", "v2"], queryFn: () => api.history() });
  const [limit, setLimit] = useState(3);
  const hidden = useMemo(() => new Set(hiddenExternal), [hiddenExternal]);
  // flattenHistory is newest first, and appFirst keeps Imperial Daily's own
  // threads above the agents' CLI sessions, so the first rows are the latest
  // calls made here.
  const rows = useMemo(() => appFirst(flattenHistory(workspaces).filter(({ chat }) =>
    !pendingDeletes.has(`chat:${chat.id}`)
    && !(chat.source === "external" && hidden.has(`${chat.agentId ?? ""}:${chat.resumeSessionId ?? chat.id}`)),
  )), [workspaces, pendingDeletes, hidden]);
  if (!rows.length) return null;
  const now = new Date();
  return (
    <section aria-label="Recent calls" className="flex w-full max-w-[22rem] min-h-0 flex-col">
      <div className="openlive-scroll flex max-h-[min(40vh,17rem)] min-h-0 flex-col overflow-y-auto">
        {rows.slice(0, limit).map(({ chat, cwd }) => (
          <CallRow key={chat.id} chat={chat} cwd={cwd} now={now} title={recentsTitle(chat, titles)} onDial={() => dialHistoryChat(chat, cwd)} />
        ))}
      </div>
      {rows.length > limit && (
        <Button variant="ghost" size="sm" className="mt-1 self-center" onClick={() => setLimit((n) => n + 10)}>Reveal more</Button>
      )}
    </section>
  );
}

/** The paper is busy: your number, your free turns, and the three doors —
 *  wait in line (auto-connects when a slot frees), bring your own model key
 *  (skips the line — it's your bill, not the paper's), or run the whole thing
 *  on your own machine (downloads coming; the desktop build already does). */
function LineUi({ line, onLeave, onOpenSettings }: {
  line: { position: number; turnsLeft: number | null };
  onLeave?: () => void; onOpenSettings: () => void;
}) {
  return (
    <div className="flex max-w-sm flex-col items-center gap-4 text-center" role="status">
      <OpenLiveOrb size={84} />
      <div>
        <p className="text-title font-semibold">The paper is busy</p>
        <p className="mt-1 text-body text-muted-foreground">
          You&apos;re #{line.position} in line — I&apos;ll put you straight through the moment a slot frees up.
          {line.turnsLeft !== null && <> You have {line.turnsLeft} free turn{line.turnsLeft === 1 ? "" : "s"} left today.</>}
        </p>
      </div>
      <div className="flex w-full flex-col gap-2">
        <Button variant="secondary" onClick={onOpenSettings}>Connect your own model key — skip the line</Button>
        <Button variant="ghost" onClick={() => window.open(downloadUrl(), "_blank", "noopener")}>Or run it yourself — get the app</Button>
        <p className="text-caption text-faint">Your key, your bill, your calls — Settings → Models. The desktop app runs the whole paper on your own machine, and you keep the parts you build.</p>
      </div>
      <button type="button" onClick={onLeave} className="text-label text-faint underline-offset-4 hover:underline">
        Leave the line
      </button>
    </div>
  );
}
void CallStage;
