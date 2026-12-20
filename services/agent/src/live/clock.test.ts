import { describe, expect, it } from "vitest";
import { clockAnswer, localClockQuestion } from "./clock";

describe("localClockQuestion", () => {
  it("catches the plain ways of asking the local time", () => {
    for (const said of ["What time is it?", "what's the time", "What time is it now?", "Do you know what time it is?", "current time?"]) {
      expect(localClockQuestion(said), said).toBe("time");
    }
  });

  it("catches the plain ways of asking the date", () => {
    for (const said of ["What's the date?", "what day is it", "What is today's date?", "what is today? "]) {
      expect(localClockQuestion(said), said).toBe("date");
    }
  });

  it("leaves a qualified question to the model", () => {
    for (const said of ["what time is it in Tokyo?", "what time is it for the meeting?", "what time does the train leave?", "what time is it on the moon?", "time is it"]) {
      expect(localClockQuestion(said), said).toBeNull();
    }
  });
});

describe("clockAnswer", () => {
  const now = new Date(2026, 11, 20, 14, 26);
  it("says the local time with its zone", () => {
    const said = clockAnswer("time", now);
    expect(said).toMatch(/^It's 2:26 PM \S+\.$/);
  });

  it("says the local date in full", () => {
    expect(clockAnswer("date", now)).toBe("It's Sunday, December 20, 2026.");
  });
});
