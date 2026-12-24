// What watching together has taught her about this person: how often they
// like a remark, which subjects landed, and whether they asked for quiet.
// Persisted per browser so a new call starts from the last one's lessons.
//
// Pure functions + a thin localStorage wrapper: the pacing rules stay testable
// without a browser.

import { WATCH_MAX_QUIET_MS, WATCH_MIN_GAP_MS, contentWords } from "./watchTogether";

export interface WatchMoment {
  /** Content words of the stretch she commented on (or would have). */
  words: string[];
  /** They said something back soon after, or asked for more. */
  liked: boolean;
}

export interface WatchProfile {
  /** Never comment sooner than this after the last remark. */
  minGapMs: number;
  /** Ask for a remark after this much quiet, even without a subject shift. */
  maxQuietMs: number;
  /** Recent judged moments, oldest first, capped. */
  moments: WatchMoment[];
  /** They asked for silence: no remarks for the rest of this video. */
  muted: boolean;
}

const KEY = "imperial-daily.watch-profile.v1";
const MAX_MOMENTS = 12;
const GAP_FLOOR_MS = 8_000, GAP_CEIL_MS = 18_000;
const QUIET_FLOOR_MS = 19_000, QUIET_CEIL_MS = 34_000;
const STEP_MS = 4_000;

export function defaultWatchProfile(): WatchProfile {
  return { minGapMs: WATCH_MIN_GAP_MS, maxQuietMs: WATCH_MAX_QUIET_MS, moments: [], muted: false };
}

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

export function loadWatchProfile(): WatchProfile {
  const base = defaultWatchProfile();
  try {
    const raw = typeof localStorage === "undefined" ? null : localStorage.getItem(KEY);
    if (!raw) return base;
    const p = JSON.parse(raw) as Partial<WatchProfile>;
    return {
      minGapMs: typeof p.minGapMs === "number" ? clamp(p.minGapMs, GAP_FLOOR_MS, GAP_CEIL_MS) : base.minGapMs,
      maxQuietMs: typeof p.maxQuietMs === "number" ? clamp(p.maxQuietMs, QUIET_FLOOR_MS, QUIET_CEIL_MS) : base.maxQuietMs,
      moments: Array.isArray(p.moments) ? p.moments.slice(-MAX_MOMENTS) : [],
      muted: p.muted === true,
    };
  } catch { return base; }
}

export function saveWatchProfile(p: WatchProfile): void {
  try { if (typeof localStorage !== "undefined") localStorage.setItem(KEY, JSON.stringify(p)); } catch { /* storage off */ }
}

export type WatchOutcome = "liked" | "ignored" | "silent" | "shushed";

/** Fold one outcome into the profile. `text`: what the video was saying when she
 *  commented, so a liked subject can be recognised next time. */
export function noteWatchOutcome(p: WatchProfile, outcome: WatchOutcome, text = ""): WatchProfile {
  const next: WatchProfile = { ...p, moments: [...p.moments] };
  const words = contentWords(text).slice(0, 12);
  if (outcome === "shushed") {
    next.muted = true;
    next.minGapMs = clamp(p.minGapMs + STEP_MS, GAP_FLOOR_MS, GAP_CEIL_MS);
    next.maxQuietMs = clamp(p.maxQuietMs + STEP_MS, QUIET_FLOOR_MS, QUIET_CEIL_MS);
  } else if (outcome === "liked") {
    // A reply means the pace was right: ease back toward the default.
    next.minGapMs = clamp(p.minGapMs - STEP_MS / 2, GAP_FLOOR_MS, GAP_CEIL_MS);
    next.maxQuietMs = clamp(p.maxQuietMs - STEP_MS / 2, QUIET_FLOOR_MS, QUIET_CEIL_MS);
  } else if (outcome === "silent" || outcome === "ignored") {
    // Ignored twice in a row: slow down rather than nag.
    const last = p.moments[p.moments.length - 1];
    if (last && !last.liked) {
      next.minGapMs = clamp(p.minGapMs + STEP_MS, GAP_FLOOR_MS, GAP_CEIL_MS);
      next.maxQuietMs = clamp(p.maxQuietMs + STEP_MS, QUIET_FLOOR_MS, QUIET_CEIL_MS);
    }
  }
  if (words.length) next.moments = [...next.moments, { words, liked: outcome === "liked" }].slice(-MAX_MOMENTS);
  return next;
}

/** Short hints for the watch prompt: what landed, what fell flat. */
export function watchHints(p: WatchProfile): { liked: string[]; disliked: string[] } {
  const liked = new Set<string>(), disliked = new Set<string>();
  for (const m of p.moments) for (const w of m.words) (m.liked ? liked : disliked).add(w);
  for (const w of liked) disliked.delete(w); // what worked outweighs a flat moment
  return { liked: [...liked].slice(-8), disliked: [...disliked].slice(-8) };
}

/** A fresh video starts unmuted; the pace lessons carry over. */
export function forNewVideo(p: WatchProfile): WatchProfile {
  return p.muted ? { ...p, muted: false } : p;
}

const SHUSH = /\b(be quiet|quiet|shush|shh|stop talking|silence|not now|let me watch|mute)\b/i;

/** Did the person ask her to stop commenting? */
export function isShush(text: string): boolean {
  return SHUSH.test(text);
}
