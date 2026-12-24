// Platform helpers shared across components (was re-defined per file).

/** Running inside the Imperial Daily desktop (Electron) shell. Module-level constant is
 *  safe for components that only render client-side; for SSR'd components that
 *  need hydration-stable markup, gate on mount instead (see AgentControls). */
export const isDesktop = typeof navigator !== "undefined" && /Electron/i.test(navigator.userAgent);

/** OS platform inside the desktop shell ("darwin" | "win32" | "linux"), "" on web. */
export const desktopPlatform: string =
  (typeof window !== "undefined" && (window as unknown as { openlive?: { platform?: string } }).openlive?.platform) || "";

/** macOS desktop: traffic lights live top-LEFT → headers clear ~84px on the left.
 *  Windows/Linux desktop: controls live top-RIGHT → clear the right edge instead. */
export const isMacDesktop = isDesktop && desktopPlatform === "darwin";

/** Whether the keyboard in front of the person is a Mac one, which is what
 *  decides whether a key is called "Control" or "Ctrl". The shell's own answer
 *  when there is one; the browser's otherwise. */
export const isMac = desktopPlatform
  ? desktopPlatform === "darwin"
  : typeof navigator !== "undefined" && /Mac/i.test(navigator.userAgent);
/** The primary shortcut modifier as that keyboard labels it. */
export const MOD = isMac ? "⌘" : "Ctrl";
/** The native menu's Settings shortcut, for the Settings buttons' tooltips; none on the web. */
export const SETTINGS_KEYS = isDesktop ? (isMac ? "⌘," : "Ctrl+,") : undefined;
export const isNonMacDesktop = isDesktop && !!desktopPlatform && desktopPlatform !== "darwin";

/** Last path segment for display ("/a/b/c" → "c"); tolerant of trailing slashes
 *  and both separators. `fallback` shows when the path is empty. */
export const basename = (p: string, fallback = ""): string =>
  p.replace(/[/\\]+$/, "").split(/[/\\]/).pop() || p || fallback;

/** macOS Screen Recording permission, as Electron's main process sees it. */
export const screenPermissionStatus = async (): Promise<string> => {
  const api = (window as unknown as { openlive?: { screen?: { status?: () => Promise<string> } } }).openlive?.screen;
  return api?.status?.() ?? "unknown";
};

/** Open the exact System Settings pane for Screen & System Audio Recording. */
export const openScreenSettings = async (): Promise<void> => {
  const api = (window as unknown as { openlive?: { screen?: { openSettings?: () => Promise<boolean> } } }).openlive?.screen;
  await api?.openSettings?.();
};

/** A screen or window the desktop shell can share, with a thumbnail for the picker. */
export interface ScreenSource { id: string; name: string; kind: "screen" | "window"; thumbnail: string; displayId?: string; current?: boolean }

/** Browser-only trap: on a Mac with an extended desktop (a TV or monitor beside
 *  the laptop), macOS 27's system screen picker can show ONLY Cancel on the
 *  external display — its Share button is never drawn (Chromium issues 590212012
 *  and 590210090). In Chrome the page can't opt out of that picker; the fix is
 *  Chrome's Use SCContentSharingPicker flag off (or the desktop app, which keeps
 *  its own source list). */
export const SCREEN_SYSTEM_PICKER_COPY = "macOS's screen picker can hide its Share button on an external display. In Safari, choose “Allow to Share Window” instead (it lists your open app windows). In Chrome, open chrome://flags/#use-sc-content-sharing-picker, set it to Disabled and relaunch — or use the Imperial Daily desktop app, which lists every screen and window itself.";

export const screenPickerTipFor = (p: { desktop: boolean; mac: boolean; chrome: boolean; safari?: boolean; extended: boolean }): string | null =>
  !p.desktop && p.mac && (p.chrome || p.safari === true) && p.extended ? SCREEN_SYSTEM_PICKER_COPY : null;

/** The tip when this is a non-desktop Safari or Chrome on macOS with more than one display. */
export const systemScreenPickerTip = (): string | null => {
  if (typeof window === "undefined" || typeof navigator === "undefined") return null;
  const extended = (window.screen as Screen & { isExtended?: boolean } | undefined)?.isExtended === true;
  const ua = navigator.userAgent;
  const chrome = /Chrome\/|Chromium\//.test(ua);
  const safari = /Safari\//.test(ua) && !/Chrome\/|Chromium\/|Edg\/|OPR\//.test(ua);
  return screenPickerTipFor({ desktop: isDesktop, mac: isMac, chrome, safari, extended });
};

/** Screens + windows from the desktop shell, or null in the browser (where
 *  getDisplayMedia shows its own native picker instead). */
export const listScreenSources = async (): Promise<ScreenSource[] | null> => {
  if (typeof window === "undefined") return null;
  const api = (window as unknown as { openlive?: { screen?: { sources?: () => Promise<ScreenSource[]> } } }).openlive?.screen;
  if (typeof api?.sources !== "function") return null;
  try {
    const r = await api.sources();
    return Array.isArray(r) ? r : [];
  } catch { return []; }
};

/** Remember the pick for the next display-media request (desktop only). */
export const chooseScreenSource = async (id: string): Promise<void> => {
  const api = (window as unknown as { openlive?: { screen?: { choose?: (id: string) => Promise<unknown> } } }).openlive?.screen;
  try { await api?.choose?.(id); } catch { /* the share attempt surfaces it */ }
};

/** The Electron preload bridge for OS actions (clipboard / open URL / pick folder),
 *  or undefined in the browser. */
export const bridge: ((op: string, arg?: string) => Promise<string>) | undefined =
  typeof window !== "undefined"
    ? (window as unknown as { openlive?: { bridge?: (op: string, arg?: string) => Promise<string> } }).openlive?.bridge
    : undefined;

/** OS notification via the desktop shell — main process shows it only when the
 *  app isn't focused; a click brings Imperial Daily forward. No-op in the browser. */
export function notifyDesktop(title: string, body?: string): void {
  if (typeof window === "undefined") return;
  (window as unknown as { openlive?: { notify?: (t: string, b?: string) => void } }).openlive?.notify?.(title, body);
}
