"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronRight, Download, MessagesSquare, Mic, Phone, RotateCcw, Search, Settings2 } from "lucide-react";
import type { HistoryChat } from "@companion/shared";
import { api } from "@/lib/api";
import { SETTINGS_KEYS } from "@/lib/platform";
import { useUi } from "@/lib/uiStore";
import { useChatReadiness } from "@/lib/live/chatReadiness";
import { accessRecoveryCopy, requestAccess, useAccessStatus } from "@/lib/live/access";
import { flowBridge } from "@/lib/flow/bridge";
import { useFlowCapabilities } from "@/lib/flow/useCapabilities";
import { flattenHistory, groupHistory } from "@/lib/historyList";
import { matchesRecents, orderRecents, recentsTitle, RECENTS_SORT, splitRecents } from "@/lib/live/recents";
import { dialHistoryChat } from "@/lib/live/resumeHistory";
import { useHistoryOverrides } from "@/lib/historyOverrides";
import { usePendingDeletes } from "@/lib/deferredDelete";
import { useDefaultAgentPending } from "@/components/settings/WhoAnswers";
import { OpenLiveMark } from "@/components/OpenLiveMark";
import { AgentSelect } from "./AgentControls";
import { HomeModelPill } from "./AgentBar";
import { CallRow } from "./CallRow";
import { CharacterTicker } from "./CharacterTicker";
import { isHosted } from "@/lib/hosted";
import { downloadUrl } from "@/lib/download";
import { isDesktop } from "@/lib/platform";
import { PowerPill } from "@/components/flow/PowerPill";
import { REPO_URL } from "@/lib/repo";
import { isPhoneBrowser } from "@/lib/phone";
import { Button, Input, Segmented, Tooltip, groupLabel } from "@/components/ui";
import { cn } from "@/lib/cn";

// Chat's home, as a phone: the one act (dial) on top with the microphone,
// camera and brain it will use, then the calls already made, newest first.
// Pressing one calls it back. Hanging up returns here, so a call never has a
// home of its own to get lost in.
//
// Three bands, top to bottom: who you are calling (a title bar, not a hero),
// the dial card, and the recents. Nothing is behind a second screen: the only
// thing that ever leaves this screen is the call itself.

// Rows drawn before "Show more": a long history still opens at once.
const PAGE = 60;

export function PhoneHome({ version, onNewCall, onOpenSettings }: {
  version: string | null;
  /** Dial: start the call at once when nothing needs the person, else open the setup that says what does. */
  onNewCall: (opts?: { dial?: boolean }) => void;
  onOpenSettings: () => void;
}) {
  const sort = useUi((s) => s.recentsSort);
  const setSort = useUi((s) => s.setRecentsSort);
  const hiddenExternal = useUi((s) => s.hiddenExternal);
  const defaultPending = useDefaultAgentPending();
  const readiness = useChatReadiness();
  const { caps, refresh: refreshCaps } = useFlowCapabilities();
  // The switch is one state in the desktop: follow its event so the pill
  // flips the moment it changes, from here or the tray, with no reload.
  useEffect(() => flowBridge()?.onArmed(refreshCaps), [refreshCaps]);
  // Mic + camera access, asked once from the dial card (never a pair of empty
  // device dropdowns). A refusal never dead-ends: the recovery card below says
  // how to undo it, and dialling re-asks until access is on.
  const access = useAccessStatus();
  const [me, setMe] = useState<{ email?: string; name?: string } | null>(null);
  useEffect(() => {
    if (!isHosted()) return;
    let live = true;
    fetch("/api/auth/me").then((r) => (r.ok ? r.json() : null)).then((d) => { if (live && d) setMe(d); }).catch(() => {});
    return () => { live = false; };
  }, []);
  const [accessCard, setAccessCard] = useState(false);
  const accessReady = access.mic === "granted" && access.cam === "granted";
  const accessBlocked = access.mic === "denied" || access.cam === "denied";
  const ensureAccess = async (): Promise<boolean> => {
    if (accessReady) return true;
    if (accessBlocked) { setAccessCard(true); return false; }
    const ok = await requestAccess();
    if (!ok) setAccessCard(true); else setAccessCard(false);
    return ok;
  };
  const checkAgain = async () => {
    if (await requestAccess()) setAccessCard(false);
  };
  const titles = useHistoryOverrides((st) => st.titles);
  const pendingDeletes = usePendingDeletes((st) => st.keys);
  const root = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(PAGE);
  // Earlier days start folded: today's calls are the ones in reach, and one
  // click opens a day. A search opens them all, since you are looking for one.
  const [openDays, setOpenDays] = useState<ReadonlySet<string>>(new Set());
  // The agents' own CLI sessions sit below, folded: available, never in the
  // way of the threads made here. A search opens them too.
  const [otherOpen, setOtherOpen] = useState(false);
  const searching = query.trim().length > 0;
  useEffect(() => setOpenDays(new Set()), [query, sort]);
  const toggleDay = (day: string) => setOpenDays((prev) => {
    const next = new Set(prev);
    if (!next.delete(day)) next.add(day);
    return next;
  });

  const { data: workspaces = [], isLoading, error } = useQuery({ queryKey: ["history", "v2"], queryFn: () => api.history() });

  const now = new Date();
  const hidden = useMemo(() => new Set(hiddenExternal), [hiddenExternal]);
  // What the list draws: everything not deleted or hidden, split so Imperial
  // Daily's own threads stay at the top and the agents' CLI sessions go under.
  const { own, other } = useMemo(() => splitRecents(flattenHistory(workspaces).filter(({ chat }) =>
    !pendingDeletes.has(`chat:${chat.id}`)
    && !(chat.source === "external" && hidden.has(`${chat.agentId ?? ""}:${chat.resumeSessionId ?? chat.id}`)),
  )), [workspaces, pendingDeletes, hidden]);
  const ownRows = useMemo(() => orderRecents(own, sort, titles).filter((r) => matchesRecents(r, query, titles)), [own, sort, titles, query]);
  const otherRows = useMemo(() => orderRecents(other, sort, titles).filter((r) => matchesRecents(r, query, titles)), [other, sort, titles, query]);

  useEffect(() => setLimit(PAGE), [query, sort]);

  const dial = (c: HistoryChat, cwd: string) => {
    void ensureAccess().then((ok) => { if (ok) dialHistoryChat(c, cwd); });
  };
  const newCall = () => { void ensureAccess().then((ok) => { if (ok) onNewCall({ dial: true }); }); };

  // ↑ and ↓ walk the dial and the calls, in the order the screen stacks them, so
  // the list is usable without reaching for the mouse. Only once focus is already
  // in the list, so arrows still do what they do everywhere else.
  const walk = (e: React.KeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const items = [...(root.current?.querySelectorAll<HTMLElement>("[data-dial]:not(:disabled)") ?? [])];
    const at = items.indexOf(document.activeElement as HTMLElement);
    const next = items[at + (e.key === "ArrowDown" ? 1 : -1)];
    if (at < 0 || !next) return;
    e.preventDefault();
    next.focus();
  };

  const shown = ownRows.slice(0, limit);
  const groups = sort === "date" ? groupHistory(shown, now) : [{ label: "", rows: shown }];

  return (
    // The reading column: 36rem on a phone width, but it keeps growing on a
    // wide window (the desktop app) instead of leaving half the screen empty.
    // The rows inside (the dial card, Recents) still cap their own line length.
    <div ref={root} onKeyDown={walk} className="mx-auto flex min-h-dvh w-full max-w-[56rem] flex-col px-5 pb-[max(1rem,env(safe-area-inset-bottom))] pt-[max(3rem,env(safe-area-inset-top))]">
      {/* The mark and the name are a title bar: this home is a list, not a greeting. */}
      <header className="flex items-center gap-3 pb-6">
        <OpenLiveMark size={36} />
        <div className="flex min-w-0 flex-col">
          <h1 className="truncate text-title-lg font-semibold tracking-tight text-foreground">Imperial Daily</h1>
          <p className="truncate text-caption text-muted-foreground">The Super Agent you can Call</p>
        </div>
        {/* Sign-in rides right of the logo: anonymous visitors get the door
            to Google; a signed-in visitor gets their initials, opening
            Settings → Account. App builds never show it. */}
        {isHosted() && (me?.email ? (
          <Tooltip label={`Signed in as ${me.email} — Account in Settings`}>
            <button type="button" onClick={onOpenSettings} aria-label={`Signed in as ${me.email}`}
              className="grid size-8 shrink-0 place-items-center rounded-full bg-accent text-label font-semibold text-accent-foreground">
              {(me.name || me.email).trim().charAt(0).toUpperCase()}
            </button>
          </Tooltip>
        ) : (
          <Tooltip label="Sign in with Google to keep your calls across devices">
            <Button size="sm" className="shrink-0" onClick={() => { location.href = "/signin"; }}>Sign in</Button>
          </Tooltip>
        ))}
        <div className="flex flex-1 items-center justify-end gap-1">
          <Tooltip label="Settings" keys={SETTINGS_KEYS}>
            <Button variant="ghost" size="md" icon onClick={onOpenSettings} aria-label="Settings"><Settings2 /></Button>
          </Tooltip>
        </div>
      </header>

      {/* The dial card: one way to start, and the three things the call will use. */}
      <section aria-label="New call" data-tour="new" className="w-full rounded-xl border border-hairline bg-card p-2 shadow-card">
        <div className="flex flex-wrap items-center gap-2 px-1">
          <Button variant="call" size="md" data-dial onClick={newCall} className="ol-call-button min-w-[9.5rem] shrink-0 justify-center gap-2 px-5 text-callout">
            <Phone aria-hidden /> New Call
          </Button>

          <div className="ml-auto flex min-w-0 items-center justify-end gap-2.5">
            {/* One enable for mic+camera replaces the device dropdowns: there is
                usually one of each, and dialling re-asks until access is on. It
                rides the top row so the two Cast dropdowns share the row below. */}
            {accessReady ? (
              <span className="flex shrink-0 items-center gap-1.5 text-caption font-semibold text-call" data-tour="access">
                <Mic aria-hidden className="size-3.5 text-call" /> Mic &amp; Cam enabled
              </span>
            ) : accessBlocked ? (
              <span className="flex shrink-0 items-center">
                <Button size="sm" data-tour="access" onClick={() => setAccessCard((v) => !v)}>
                  <Mic aria-hidden /> Mic &amp; camera blocked
                </Button>
              </span>
            ) : (
              <span className="flex shrink-0 items-center">
                <Button size="sm" data-tour="access" onClick={() => void ensureAccess()}>
                  <Mic aria-hidden /> Enable mic &amp; camera
                </Button>
              </span>
            )}
            {/* The one thing a call still needs, said here rather than on a screen of
                its own. Pressing it fixes it; hovering says why it is needed. */}
            {!readiness.loading && readiness.gap && !(isPhoneBrowser() && readiness.gap === "models") && (
              <Tooltip label={readiness.tip} className="min-w-0">
                <button type="button" data-tour="chat-status" onClick={readiness.fix}
                  className="flex min-w-0 max-w-full items-center gap-1.5 rounded-full px-2 py-1.5 text-left text-label text-arc-text transition hover:bg-arc-soft">
                  <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-arc" />
                  <span className="min-w-0 truncate">{readiness.label}</span>
                </button>
              </Tooltip>
            )}
            {/* Computer Use's on/off, beside the call's status: the desktop app only, since the website is a call. */}
            {isDesktop && !isHosted() && caps && !caps.addonError && (
              <PowerPill name="Computer Use" tour="flow-power" on={!!caps.armed} onFlip={() => flowBridge()?.setArmed(!caps.armed)} />
            )}
          </div>
        </div>

        {/* The Cast drifting past: a face and a line from each character,
            inviting the call. Picking one is the Cast dropdown's pick. */}
        <CharacterTicker className="mt-2 border-t border-hairline pt-2" />

        <div className="mt-2 flex items-center gap-2 px-1">
          {/* The call-line picker: who answers this call — Alice of SIFTA Free,
              or a coding-agent line (Hermes, OpenCode, Codex, Cursor…). On the
              website too: a visitor picks their line; the site only shows ours.
              `min-w-0` all the way down the chain (wrapper → Tooltip → pill →
              label), or the pill's max-width never clamps and it overlaps its
              neighbour. */}
          <span className="flex min-w-0 flex-1 items-center" data-tour="talk-to">
            <AgentSelect up pending={defaultPending} />
          </span>
          {/* The model, in the app only: what the bound agent (or the API key)
              will run. The website decides that for the visitor.
              `min-w-0` all the way down the chain (wrapper → pill → label), and
              a bounded width, so the two pills shrink and truncate instead of
              colliding when the Cast line name is long. */}
          {!isHosted() && (
            <span className="flex min-w-0 max-w-[13.75rem] shrink items-center">
              <HomeModelPill />
            </span>
          )}
        </div>

        {/* The way back from an accidental Block: the browser will not ask
            again, so this says where the switch lives, then re-checks. */}
        {accessCard && accessBlocked && (
          <div role="alert" className="mx-1 mt-2 rounded-lg border border-arc bg-arc-soft px-3 py-2.5">
            <p className="text-label font-medium text-arc-text">Mic &amp; camera are blocked for this site</p>
            <p className="mt-1 text-caption leading-relaxed text-muted-foreground">{accessRecoveryCopy()}</p>
            <div className="mt-2 flex flex-wrap gap-2">
              <Button size="sm" onClick={() => void checkAgain()}><RotateCcw aria-hidden /> I allowed it — check again</Button>
              {flowBridge() && (
                <Button size="sm" variant="secondary" onClick={() => void flowBridge()?.openSettings("microphone")}>Open mic settings</Button>
              )}
            </div>
          </div>
        )}
      </section>

      {/* Recents: every call, the way a phone lists them. New Call is the row
          above this list, so pressing ↑ Enter dials and ↓ Enter resumes. */}
      <section aria-label="Recents" data-tour="resume" className="mt-8 flex flex-col">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 pb-2">
          <div className="flex items-baseline gap-2">
            <h2 className={groupLabel}>Recents</h2>
            {ownRows.length + otherRows.length > 0 && <span className="text-caption tabular-nums text-faint">{ownRows.length + otherRows.length}</span>}
          </div>
          <div className="ml-auto flex items-center gap-2">
            <Segmented label="Sort recents" size="sm" value={sort} onChange={setSort}
              options={RECENTS_SORT.map((o) => ({ id: o.id, label: o.label, title: o.title }))} />
            <Input type="search" size="sm" icon={<Search />} value={query} spellCheck={false} data-history-search="chat"
              onChange={(e) => setQuery(e.target.value)} placeholder="Search" aria-label="Search calls"
              className="w-28 sm:w-36" />
          </div>
        </div>

        {hiddenExternal.length > 0 && (
          <Button variant="ghost" size="sm" className="mb-1 self-start" onClick={() => useUi.getState().clearHiddenExternal()}>
            Unhide {hiddenExternal.length} hidden CLI session{hiddenExternal.length === 1 ? "" : "s"}
          </Button>
        )}
        {isLoading && <SkeletonRows />}
        {error && <p className="px-2 py-6 text-label text-muted-foreground">Couldn&apos;t read your calls.</p>}
        {!isLoading && !error && ownRows.length === 0 && otherRows.length === 0 && (
          <div className="animate-fade-in flex flex-col items-center gap-1 px-6 pb-4 pt-12 text-center">
            <MessagesSquare className="mb-1 size-5 text-faint" aria-hidden />
            <p className="break-words text-body text-muted-strong">
              {query.trim() ? <>Nothing matches &ldquo;{query.trim()}&rdquo;.</> : "No calls yet."}
            </p>
            {!query.trim() && <p className="max-w-xs text-caption text-muted-foreground">Start one above and it lands here, newest first.</p>}
          </div>
        )}

        {groups.map((g, i) => (
          // The newest day stays open; every older one folds behind its heading.
          (() => {
            const folded = !!g.label && i > 0 && !searching && !openDays.has(g.label);
            return (
              <div key={g.label || "rows"}>
                {g.label && (
                  <h3 className={cn("pt-4", groupLabel)}>
                    <button type="button" onClick={() => toggleDay(g.label)} aria-expanded={!folded}
                      className="flex w-full items-center gap-1.5 rounded-lg px-2 pb-1 text-left transition hover:text-foreground">
                      <ChevronRight aria-hidden className={cn("size-3.5 shrink-0 text-faint transition-transform duration-fast", !folded && "rotate-90")} />
                      <span>{g.label}</span>
                      <span className="text-caption font-normal tabular-nums text-faint">{g.rows.length}</span>
                    </button>
                  </h3>
                )}
                {!folded && g.rows.map(({ chat, cwd }) => (
                  <CallRow key={chat.id} chat={chat} cwd={cwd} now={now} title={recentsTitle(chat, titles)} onDial={() => dial(chat, cwd)} />
                ))}
              </div>
            );
          })()
        ))}

        {ownRows.length > limit && (
          <Button variant="ghost" size="sm" className="mt-2 self-start" onClick={() => setLimit((n) => n + PAGE)}>Show more</Button>
        )}

        {/* The agents' own CLI sessions, available below the threads made here. */}
        {otherRows.length > 0 && (
          <div className="pt-4">
            <h3 className={groupLabel}>
              <button type="button" onClick={() => setOtherOpen((v) => !v)} aria-expanded={searching || otherOpen}
                className="flex w-full items-center gap-1.5 rounded-lg px-2 pb-1 text-left transition hover:text-foreground">
                <ChevronRight aria-hidden className={cn("size-3.5 shrink-0 text-faint transition-transform duration-fast", (searching || otherOpen) && "rotate-90")} />
                <span>Other sessions</span>
                <span className="text-caption font-normal tabular-nums text-faint">{otherRows.length}</span>
              </button>
            </h3>
            {(searching || otherOpen) && otherRows.map(({ chat, cwd }) => (
              <CallRow key={chat.id} chat={chat} cwd={cwd} now={now} title={recentsTitle(chat, titles)} onDial={() => dial(chat, cwd)} />
            ))}
          </div>
        )}
      </section>

      <footer className="mt-auto flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 pt-10 text-caption text-faint">
        <span>
          <a href={REPO_URL} target="_blank" rel="noreferrer" className="text-title font-bold text-accent underline-offset-4 hover:underline"><span>Install </span><span className="text-success">your</span> <span className="text-destructive">#SIFTA</span> <span className="text-sifta-yellow">node</span></a>
          {version ? ` · v${version}` : "."}
        </span>
        {/* The download, at the footer's right edge on every screen: the
            releases page (or the deployment's own URL) holds every build. */}
        <a href={downloadUrl()} target="_blank" rel="noreferrer"
          className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-label font-medium text-muted-strong transition hover:bg-arc-soft hover:text-foreground">
          <Download className="size-3.5" aria-hidden /> Download the app
        </a>
      </footer>
    </div>
  );
}

/** Row-shaped placeholders while the list loads, holding the rows' height so nothing jumps. */
function SkeletonRows() {
  return (
    <div role="status" className="ol-skeleton">
      <span className="sr-only">Loading calls</span>
      {Array.from({ length: 5 }, (_, i) => (
        <div key={i} aria-hidden className="flex min-h-12 items-center gap-2.5 px-2 py-1.5">
          <span className="size-8 shrink-0 rounded-full bg-foreground/[0.06]" />
          <span className="flex min-w-0 flex-1 flex-col gap-1.5">
            <span className="h-2.5 w-2/3 rounded-full bg-foreground/[0.07]" />
            <span className="h-2 w-1/3 rounded-full bg-foreground/[0.05]" />
          </span>
        </div>
      ))}
    </div>
  );
}
