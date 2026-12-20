// One enable flow for the microphone and camera: probe both permission
// states, ask once for both, and — when the browser was refused — say exactly
// how to undo that, because a denied browser never shows the prompt again.
// Screen sharing is deliberately not pre-granted here: browsers cannot grant
// it ahead of time, so the picker still opens per share inside a call (the
// desktop app's Screen Recording TCC grant is the bridge's own flow).

import { useCallback, useEffect, useState } from "react";
import { openOwnMic, usesBuiltinMicOnly } from "./devices";

export type AccessState = "granted" | "prompt" | "denied" | "unknown";

export interface AccessStatus {
  mic: AccessState;
  cam: AccessState;
}

const probe = async (name: "microphone" | "camera"): Promise<AccessState> => {
  try {
    if (!navigator.permissions?.query) return "unknown";
    const s = await navigator.permissions.query({ name: name as PermissionName });
    return s.state === "granted" || s.state === "prompt" || s.state === "denied" ? s.state : "unknown";
  } catch {
    return "unknown";
  }
};

/** Both states now, plus a live subscription: fixing the browser setting
 *  flips `onchange`, and the home updates itself. */
export function useAccessStatus(): AccessStatus {
  const [status, setStatus] = useState<AccessStatus>({ mic: "unknown", cam: "unknown" });
  const refresh = useCallback(async () => {
    const [mic, cam] = await Promise.all([probe("microphone"), probe("camera")]);
    setStatus((s) => (s.mic === mic && s.cam === cam ? s : { mic, cam }));
  }, []);
  useEffect(() => {
    void refresh();
    const statuses: PermissionStatus[] = [];
    let stopped = false;
    (async () => {
      for (const name of ["microphone", "camera"] as const) {
        try {
          const s = await navigator.permissions?.query({ name: name as PermissionName });
          if (!s || stopped) continue;
          statuses.push(s);
          s.onchange = () => void refresh();
        } catch { /* unsupported here: the button's own ask still works */ }
      }
    })();
    return () => { stopped = true; for (const s of statuses) s.onchange = null; };
  }, [refresh]);
  return status;
}

/** Ask for mic + camera and release the tracks at once — the grant and the
 *  named devices are the point, not a stream. On a Mac the mic goes through
 *  the built-in-only path so the OS default (an iPhone mic) is never opened;
 *  the camera asks separately. Resolves true only when both opened. In the
 *  desktop app the same call rides Electron's own permission handling. */
export async function requestAccess(): Promise<boolean> {
  try {
    if (usesBuiltinMicOnly()) {
      const mic = await openOwnMic();
      mic.getTracks().forEach((t) => t.stop());
      const cam = await navigator.mediaDevices.getUserMedia({ video: true });
      cam.getTracks().forEach((t) => t.stop());
      return true;
    }
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: true });
    stream.getTracks().forEach((t) => t.stop());
    return true;
  } catch {
    return false;
  }
}

/** What an accidental Block needs, per browser family: the padlock steps are
 *  the only way back, because the prompt never reappears after a refusal. */
export function accessRecoveryCopy(): string {
  const ua = navigator.userAgent;
  if (/Edg\//.test(ua)) return "Edge: click the padlock in the address bar → Site permissions → set Microphone and Camera to Allow.";
  if (/Chrome\//.test(ua) && !/Edg\//.test(ua)) return "Chrome: click the padlock in the address bar → Site settings → set Microphone and Camera to Allow.";
  if (/Firefox\//.test(ua)) return "Firefox: click the padlock in the address bar → Connection settings… → allow the microphone and camera for this site.";
  if (/Safari/.test(ua)) return "Safari: in the address bar, click the site icon → Settings for This Website → set Camera and Microphone to Allow.";
  return "In your browser's site settings for this page, set the microphone and camera to Allow.";
}
