import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { _resetWatchMediaForTests, holdVideo, pauseVideoForSpeech, playVideo, refreshMediaStatus, resumeVideoAfterSpeech, videoHeld } from "./watchMedia";

const calls: string[] = [];
let serverHeld = false;

beforeEach(() => {
  calls.length = 0;
  serverHeld = false;
  _resetWatchMediaForTests();
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: { body?: string }) => {
    const action = JSON.parse(init?.body || "{}").action as string;
    calls.push(action);
    if (action === "hold") serverHeld = true;
    if (action === "play" || action === "release") serverHeld = false;
    const body = action === "status"
      ? { ok: true, playing: false, paused: true, held: serverHeld, url: "https://youtube.com/watch?v=x" }
      : action === "hold"
        ? { ok: true, paused: true, held: true, url: "https://youtube.com/watch?v=x" }
        : action === "auto-play"
          ? { ok: true, playing: !serverHeld, resumed: !serverHeld, held: serverHeld }
          : { ok: true, playing: true, resumed: true, url: "https://youtube.com/watch?v=x" };
    return { ok: true, json: async () => body } as unknown as Response;
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("watchMedia hold", () => {
  it("holds the video and never auto-resumes after speech", async () => {
    await holdVideo();
    expect(videoHeld()).toBe(true);
    expect(calls).toEqual(["hold"]);
    resumeVideoAfterSpeech();
    // flush any queued work and a would-be resume timer
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toEqual(["hold"]);
  });

  it("explicit play releases the hold and resumes", async () => {
    await holdVideo();
    await playVideo();
    expect(videoHeld()).toBe(false);
    expect(calls).toEqual(["hold", "play"]);
  });

  it("speech pause while held does not send a second pause or auto-play", async () => {
    await holdVideo();
    await pauseVideoForSpeech();
    expect(calls.filter((c) => c === "auto-play")).toEqual([]);
  });

  it("refresh keeps held state in sync and reports not playing", async () => {
    await holdVideo();
    const st = await refreshMediaStatus();
    expect(st.playing).toBe(false);
    expect(st.active).toBe(true);
    expect(videoHeld()).toBe(true);
  });
});
