import { describe, expect, it } from "vitest";
import { defaultWatchProfile, isShush, noteWatchOutcome, watchHints, forNewVideo } from "./watchProfile";
import { WATCH_MAX_QUIET_MS, WATCH_MIN_GAP_MS } from "./watchTogether";

describe("watch profile", () => {
  it("starts on the default pacing", () => {
    const p = defaultWatchProfile();
    expect(p.minGapMs).toBe(WATCH_MIN_GAP_MS);
    expect(p.maxQuietMs).toBe(WATCH_MAX_QUIET_MS);
    expect(p.moments).toEqual([]);
    expect(p.muted).toBe(false);
  });

  it("a remark that landed tightens the pace back toward the default", () => {
    const slow = { ...defaultWatchProfile(), minGapMs: 30_000, maxQuietMs: 60_000 };
    const p = noteWatchOutcome(slow, "liked", "bitcoin governance consensus upgrade");
    expect(p.minGapMs).toBeLessThan(slow.minGapMs);
    expect(p.maxQuietMs).toBeLessThan(slow.maxQuietMs);
    expect(p.moments.at(-1)).toMatchObject({ liked: true });
  });

  it("two ignored remarks in a row slow it down; 'be quiet' mutes the video", () => {
    let p = defaultWatchProfile();
    p = noteWatchOutcome(p, "ignored", "ad read about a mattress");
    p = noteWatchOutcome(p, "ignored", "more ad copy");
    expect(p.minGapMs).toBeGreaterThan(WATCH_MIN_GAP_MS);
    p = noteWatchOutcome(p, "shushed", "the same ad again");
    expect(p.muted).toBe(true);
    // A new video lifts the mute, but the lesson that it was too much stays.
    const fresh = forNewVideo(p);
    expect(fresh.muted).toBe(false);
    expect(fresh.minGapMs).toBeGreaterThan(WATCH_MIN_GAP_MS);
  });

  it("hints prefer what landed and drop words that did not", () => {
    let p = defaultWatchProfile();
    p = noteWatchOutcome(p, "liked", "consensus governance");
    p = noteWatchOutcome(p, "ignored", "governance mattress ad");
    const h = watchHints(p);
    expect(h.liked).toContain("consensus");
    expect(h.liked).toContain("governance");
    expect(h.disliked).not.toContain("governance"); // what worked outweighs a flat moment
    expect(h.disliked).toContain("mattress");
  });

  it("recognises a request for quiet in ordinary speech", () => {
    expect(isShush("be quiet for a second")).toBe(true);
    expect(isShush("ok not now")).toBe(true);
    expect(isShush("what do you think about this part")).toBe(false);
  });
});
