"use client";

import { useEffect, useMemo, useState } from "react";
import type { DeviceOpt } from "./liveStore";
import { isMac } from "../platform";
import { isPhoneBrowser } from "../phone";

export type DeviceKind = "audioinput" | "audiooutput" | "videoinput";

const NOUN: Record<DeviceKind, string> = { audioinput: "Microphone", audiooutput: "Speaker", videoinput: "Camera" };

/** Chromium lists the system default twice more under these ids, which "System default" already covers. */
const ALIASES = new Set(["default", "communications"]);

type MicLike = Pick<MediaDeviceInfo, "kind" | "deviceId" | "label">;

/** iPhone/iPad/Continuity microphones are Wi-Fi devices; a Mac must use its own. */
const PHONE_MIC = /\b(iphone|ipad|ipod)\b|continuity/i;
const BUILTIN_MAC_MIC = /macbook|built[- ]?in|internal|imac|mac mini|mac studio|mac pro/i;

export const isPhoneMicLabel = (label: string): boolean => PHONE_MIC.test(label);
/** True only for a Mac's own internal microphone — never an iPhone, Continuity or outside mic. */
export const isBuiltinMacMicLabel = (label: string): boolean =>
  !isPhoneMicLabel(label) && BUILTIN_MAC_MIC.test(label);

/** A desktop Mac (not an iPhone/iPad browser, even one sending a Mac user agent). */
export const isMacComputer = (): boolean =>
  isMac && !isPhoneBrowser() && typeof navigator !== "undefined" && (navigator.maxTouchPoints ?? 0) < 2;

/** On a Mac only the built-in microphone is ever opened or listed. */
export const usesBuiltinMicOnly = (): boolean => isMacComputer();

/** The Mac's built-in microphone, among enumerated audio inputs (empty labels
 *  before mic permission is granted). */
export function builtinMacMic(devs: readonly MicLike[]): MicLike | undefined {
  if (!isMacComputer()) return undefined;
  return devs.find((d) => d.kind === "audioinput" && d.deviceId && !ALIASES.has(d.deviceId)
    && isBuiltinMacMicLabel(d.label));
}

/** The microphone picker on a Mac lists only its own built-in mic; an iPhone,
 *  Continuity or outside mic is never offered. Phone browsers keep their own mic. */
export function micOptions(devs: readonly MicLike[]): DeviceOpt[] {
  const all = deviceOptions([...devs], "audioinput");
  if (!isMacComputer()) return all;
  return all.filter((o) => isBuiltinMacMicLabel(o.label));
}

const MIC_BASE: MediaTrackConstraints = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };

/** Opens the microphone for voice. On a Mac this opens ONLY its built-in
 *  microphone: a saved pick, the OS default and any iPhone/Continuity or
 *  outside mic are never used or kept. */
export async function openOwnMic(
  preferredId?: string,
  base: MediaTrackConstraints = MIC_BASE,
  opts: { ideal?: boolean } = {},
): Promise<MediaStream> {
  const md = typeof navigator !== "undefined" ? navigator.mediaDevices : undefined;
  if (!md?.getUserMedia) throw new Error("Media devices unavailable");
  const open = (id?: string, strict = true) => md.getUserMedia({
    audio: id ? { ...base, deviceId: strict ? { exact: id } : { ideal: id } } : base,
  });
  if (!isMacComputer()) return open(preferredId, !opts.ideal);

  let devs: MicLike[] = [];
  try { devs = await md.enumerateDevices(); } catch { /* labels may be hidden */ }
  const own = builtinMacMic(devs);
  if (own) return open(own.deviceId);
  // Labels are visible and no internal Mac mic was offered: never borrow
  // another microphone (an iPhone/Continuity or USB one) instead.
  if (devs.some((d) => d.kind === "audioinput" && !!d.label)) {
    throw new Error("This Mac's built-in microphone was not found; refusing to use any other microphone.");
  }
  // Labels stay hidden until the first microphone grant. Open the OS default
  // only to reveal them, and keep it only if it is the Mac's own mic.
  const first = await open();
  const label = first.getAudioTracks()[0]?.label ?? "";
  if (isBuiltinMacMicLabel(label)) return first;
  first.getTracks().forEach((t) => t.stop());
  let after: MicLike[] = [];
  try { after = await md.enumerateDevices(); } catch { /* no labels */ }
  const mac = builtinMacMic(after);
  if (mac) return open(mac.deviceId);
  throw new Error("No built-in Mac microphone found; refusing to use any other microphone.");
}

/** The devices of one kind. A label is empty until mic access is granted, so it is numbered instead. */
export function deviceOptions(devs: Pick<MediaDeviceInfo, "kind" | "deviceId" | "label">[], kind: DeviceKind): DeviceOpt[] {
  return devs.filter((d) => d.kind === kind).map((d, i) => ({ id: d.deviceId, label: d.label || `${NOUN[kind]} ${i + 1}` }));
}

/** The picker's choices: the system default, then every real device. The default
 *  is named for its kind, so two pickers side by side are not both "System default". */
export function withDefault(opts: DeviceOpt[], label = "System default"): DeviceOpt[] {
  return [{ id: "", label }, ...opts.filter((o) => o.id && !ALIASES.has(o.id))];
}

/** A saved pick that is no longer plugged in is the system default. */
export const pickedDevice = (opts: DeviceOpt[], saved: string): string => (opts.some((o) => o.id === saved) ? saved : "");

/** Microphones and speakers, kept current as devices come and go. `named` is false until the browser reveals labels. */
export function useDevices() {
  const [devs, setDevs] = useState<MediaDeviceInfo[]>([]);
  useEffect(() => {
    const md = typeof navigator !== "undefined" ? navigator.mediaDevices : undefined;
    if (!md?.enumerateDevices) return;
    let live = true;
    const read = () => void md.enumerateDevices().then((d) => { if (live) setDevs(d); }).catch(() => {});
    read();
    md.addEventListener("devicechange", read);
    return () => { live = false; md.removeEventListener("devicechange", read); };
  }, []);
  return useMemo(() => ({
    mics: withDefault(micOptions(devs), "Microphone"),
    speakers: withDefault(deviceOptions(devs, "audiooutput"), "Speaker"),
    cams: withDefault(deviceOptions(devs, "videoinput"), "Camera"),
    named: devs.some((d) => d.label),
  }), [devs]);
}
