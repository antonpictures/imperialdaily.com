"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import { AppWindow, Loader2, Monitor, Settings } from "lucide-react";
import { useLiveStore } from "@/lib/live/liveStore";
import { usePresence } from "@/lib/usePopIn";
import { useMenuKeys } from "@/lib/useMenuKeys";
import { menuItem, menuLabel, menuPanel, MenuCheck, Button } from "@/components/ui";
import { isDesktop, listScreenSources, openScreenSettings, type ScreenSource } from "@/lib/platform";
import { cn } from "@/lib/cn";

/** The share menu anchored to the Share button. Desktop lists every screen and
 *  window the shell can hand over, with thumbnails. The browser never renders
 *  this: it goes straight to the browser's own picker (no intermediate menu). */
export function ScreenPicker({ rootRef, onPick }: {
  /** Wraps the trigger(s) and this panel: a press outside it closes the menu. */
  rootRef: RefObject<HTMLElement | null>;
  onPick: (id: string) => void;
}) {
  const open = useLiveStore((s) => s.screenPickerOpen);
  const sharedId = useLiveStore((s) => s.sharedSourceId);
  const close = useCallback(() => useLiveStore.getState().set({ screenPickerOpen: false }), []);
  const panelRef = useRef<HTMLDivElement>(null);
  const mounted = usePresence(panelRef, open);
  useMenuKeys(rootRef, open, close);

  // Fetched fresh on every open: a window opened a minute ago should be there.
  const [sources, setSources] = useState<ScreenSource[] | null>(null);
  useEffect(() => {
    if (!open || !isDesktop) return;
    let live = true;
    setSources(null);
    void listScreenSources().then((s) => { if (live) setSources(s ?? []); });
    return () => { live = false; };
  }, [open]);

  if (!mounted || !isDesktop) return null;
  const screens = (sources ?? []).filter((s) => s.kind === "screen");
  const windows = (sources ?? []).filter((s) => s.kind !== "screen");
  const row = (s: ScreenSource) => (
    <button key={s.id} role="menuitemradio" aria-checked={s.id === sharedId}
      onClick={() => onPick(s.id)}
      className={cn(menuItem, "text-label", s.id === sharedId ? "text-foreground" : "text-muted-foreground")}>
      {s.thumbnail
        ? <img src={s.thumbnail} alt="" className="h-8 w-14 shrink-0 rounded-sm object-cover" />
        : <span className="grid h-8 w-14 shrink-0 place-items-center rounded-sm bg-foreground/5">
            {s.kind === "screen" ? <Monitor className="size-4 text-faint" /> : <AppWindow className="size-4 text-faint" />}
          </span>}
      <span className="min-w-0 flex-1 truncate">{s.name}</span>
      {s.current && s.kind === "screen" && <span className="shrink-0 text-micro text-faint">This screen</span>}
      {s.id === sharedId && <MenuCheck />}
    </button>
  );

  return (
    <div ref={panelRef} role="menu" aria-label="Share a screen or window"
      className={cn("absolute bottom-full left-0 z-overlay mb-3 w-80 max-w-[calc(100vw-2rem)]", menuPanel)}>
      <div className="max-h-[min(55vh,24rem)] overflow-y-auto">
        {sources === null && (
          <div className="flex items-center gap-2 px-2.5 py-2 text-label text-faint">
            <Loader2 className="size-4 animate-spin" /> Looking for screens…
          </div>
        )}
        {sources !== null && screens.length > 0 && (
          <>
            <div aria-hidden className={menuLabel}>Screens</div>
            {screens.map(row)}
          </>
        )}
        {sources !== null && windows.length > 0 && (
          <>
            <div aria-hidden className={menuLabel}>Windows</div>
            {windows.map(row)}
          </>
        )}
        {sources !== null && sources.length === 0 && (
          <div className="flex flex-col gap-2 px-2.5 py-2">
            <p className="text-label text-faint">
              No screens or windows found. macOS hides them until Screen Recording is allowed.
            </p>
            <Button variant="ghost" size="sm" className="justify-start" onClick={() => void openScreenSettings()}>
              <Settings className="size-4" /> Open Screen Recording settings
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
