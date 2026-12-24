import { describe, expect, it } from "vitest";
import { watchIntentFor } from "./watchIntent";

describe("watchIntentFor", () => {
  it("holds on explicit pause, keep-paused, and discussion requests", () => {
    for (const s of [
      "pause the video",
      "stop it",
      "keep it paused",
      "leave it on pause for now",
      "hold on, let's discuss this",
      "let's dwell on this a little bit more",
      "I want to discuss this a little bit more",
      "I'll tell you when to play",
      "not ready to play yet",
      "don't play it yet",
      "don't resume the video",
      "for now keep it paused",
      "wait",
      "hold on",
      "hold the video for a minute",
      "I'm not ready to go with the video yet",
    ]) {
      expect(watchIntentFor(s), s).toBe("hold");
    }
  });

  it("plays on explicit play/resume/continue", () => {
    for (const s of [
      "play the video",
      "play it",
      "play",
      "resume",
      "unpause it",
      "press play",
      "let it play",
      "go ahead and play it",
      "you can play now",
      "turn the video back on",
      "can you press play?",
      "could you please hit play?",
      "can you play the video?",
      "you wanna press play?",
    ]) {
      expect(watchIntentFor(s), s).toBe("play");
    }
    // "continue" only releases when a hold is active.
    expect(watchIntentFor("continue", false)).toBeNull();
    expect(watchIntentFor("continue", true)).toBe("play");
    expect(watchIntentFor("go on", true)).toBe("play");
  });

  it("ignores questions and unrelated talk", () => {
    for (const s of [
      "did you pause it?",
      "why did you stop the video?",
      "what do you think about that?",
      "that was interesting",
      "I married another person in that future",
    ]) {
      expect(watchIntentFor(s, true), s).toBeNull();
    }
  });

  it("treats a polite pause request as hold, not a question", () => {
    expect(watchIntentFor("can you pause the video?")).toBe("hold");
    expect(watchIntentFor("could you hold it for a minute?")).toBe("hold");
    expect(watchIntentFor("why did you pause it?")).toBeNull();
  });

  it("does not treat ordinary talk as play when the video is not held", () => {
    expect(watchIntentFor("so the light switch story is about simulation theory", false)).toBeNull();
  });
});
