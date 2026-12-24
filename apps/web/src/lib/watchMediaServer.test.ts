import { describe, expect, it } from "vitest";
import { _watchMediaInternalsForTests as I } from "./watchMediaServer";

type MockMedia = {
  srcObject: unknown;
  paused: boolean;
  ended: boolean;
  currentTime: number;
  duration: number;
  pause: () => void;
  play: () => { catch: (fn: () => void) => void };
};

function media(opts: Partial<MockMedia> = {}): MockMedia {
  const m: MockMedia = {
    srcObject: null,
    paused: false,
    ended: false,
    currentTime: 100,
    duration: 600,
    pause: () => { m.paused = true; },
    play: () => { m.paused = false; return { catch: () => undefined }; },
    ...opts,
  };
  return m;
}

function run(js: string, items: MockMedia[]) {
  const doc = { querySelectorAll: () => items };
  const location = { href: "https://www.youtube.com/watch?v=x" };
  // eslint-disable-next-line no-new-func
  return new Function("document", "location", `return ${js}`)(doc, location) as string;
}

describe("watchMediaServer media scan", () => {
  it("ignores the call's own MediaStream preview/audio in pause and status", () => {
    const streamVideo = media({ srcObject: {} });
    const streamAudio = media({ srcObject: {} });
    expect(run(I.PAUSE_JS, [streamVideo, streamAudio])).toBe("N|https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3Dx");
    expect(streamVideo.paused).toBe(false);
    expect(streamAudio.paused).toBe(false);
    expect(run(I.STATUS_JS, [streamVideo, streamAudio])).toBe("");
  });

  it("pauses and resumes the real video, not the MediaStream element", () => {
    const streamAudio = media({ srcObject: {} });
    const real = media();
    const paused = run(I.PAUSE_JS, [streamAudio, real]);
    expect(paused).toBe("P|https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3Dx|1");
    expect(real.paused).toBe(true);
    expect(streamAudio.paused).toBe(false);
    expect(run(I.STATUS_JS, [streamAudio, real])).toBe("S|1|0|100|600|https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3Dx");
    const resumed = run(I.resumeJs({ "https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3Dx": [1] }), [streamAudio, real]);
    expect(resumed).toBe("R|https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3Dx|1");
    expect(real.paused).toBe(false);
  });

  it("explicit-play fallback never resumes a MediaStream element", () => {
    const streamVideo = media({ srcObject: {}, paused: true, currentTime: 0 });
    expect(run(I.resumeJs(null), [streamVideo])).toBe("N|https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3Dx");
    expect(streamVideo.paused).toBe(true);
  });
});
