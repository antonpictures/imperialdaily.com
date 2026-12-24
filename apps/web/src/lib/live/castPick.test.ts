import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DEFAULT_CALL_LINES } from "@companion/shared";
import { addressedCast, castPick, checkedLineIdFor, lineChoiceWrites, lineEchoFor, modelChoiceWrites, selectedLineId } from "./castPick";

describe("castPick", () => {
  it("sends to the server only in a live call, for every default line", () => {
    for (const l of DEFAULT_CALL_LINES) {
      expect(castPick(true, l)).toEqual({ server: l.id, local: null });
    }
  });

  it("picks locally after hang-up / in the lobby, for every default line", () => {
    for (const l of DEFAULT_CALL_LINES) {
      expect(castPick(false, l)).toEqual({ server: null, local: { activeLine: l.id, activeSpeaker: l.operator } });
    }
  });

  it("checks exactly one line: the pick wins over a coincidental provider match", () => {
    // Regression: Alice picked in the lobby while liveProviderId resolved to
    // Nvidia's default model (Jensen's line) showed two checkmarks.
    expect(checkedLineIdFor("alice", "nvidia", "alice")).toBe("alice");
    expect(checkedLineIdFor(undefined, "nvidia", "alice")).toBe("nvidia");
    expect(checkedLineIdFor(undefined, undefined, "alice")).toBe("alice");
    expect(checkedLineIdFor(undefined, undefined, undefined)).toBeUndefined();
  });

  it("clears sendLine on teardown, so a stale sender can never swallow a pick", () => {
    const src = readFileSync(new URL("./useLiveSession.ts", import.meta.url), "utf8");
    expect(src).toContain("sendLine: undefined");
  });
});

describe("addressedCast", () => {
  const cast = [
    { id: "cursor", name: "SpaceX Free", aliases: ["Elon", "Elon Musk", "SpaceX"] },
    { id: "copilot", name: "The Octocat Free", aliases: ["Octocat", "GitHub", "Copilot"] },
    { id: "alice", name: "Alice" },
  ];
  it("finds a cast member by alias, name, or first real word", () => {
    expect(addressedCast("Elon", cast)?.id).toBe("cursor");
    expect(addressedCast("You're not actually Elon Musk.", cast)?.id).toBe("cursor");
    expect(addressedCast("Hey, Octocat!", cast)?.id).toBe("copilot");
    expect(addressedCast("Alice, what now?", cast)?.id).toBe("alice");
    expect(addressedCast("what's on the TV?", cast)).toBeUndefined();
  });
  it("earliest mention wins and articles never claim the floor", () => {
    expect(addressedCast("Octocat, ask Elon later", cast)?.id).toBe("copilot");
    expect(addressedCast("the thing is, what now?", cast)).toBeUndefined();
  });
});

describe("lineChoiceWrites", () => {
  it("writes nothing on the website: a visitor's pick belongs to the visit", () => {
    expect(lineChoiceWrites({ id: "nvidia", operator: "maria", provider: "nvidia" }, { hosted: true, inCall: false })).toEqual({});
  });

  it("a provider line clears an agent bind and saves the call line, never the served default", () => {
    // Regression: calling a character wrote its provider+model into
    // liveProviderId/liveModel, changing what the app serves online.
    expect(lineChoiceWrites({ id: "nvidia", operator: "maria", provider: "nvidia", model: "row-model" }, { hosted: false, inCall: false }))
      .toEqual({ bind: null, settings: { callLine: "nvidia" } });
    expect(lineChoiceWrites({ id: "nvidia", operator: "maria", provider: "nvidia", model: "row-model" }, { hosted: false, inCall: true }))
      .toEqual({ bind: null });
  });

  it("an agent line binds that agent", () => {
    expect(lineChoiceWrites({ id: "cursor", operator: "cursor" }, { hosted: false, inCall: false })).toEqual({ bind: "cursor" });
  });

  it("any other line in the lobby becomes the saved default; mid-call nothing is saved", () => {
    expect(lineChoiceWrites({ id: "custom", operator: "alice" }, { hosted: false, inCall: false })).toEqual({ settings: { callLine: "custom" } });
    expect(lineChoiceWrites({ id: "custom", operator: "alice" }, { hosted: false, inCall: true })).toEqual({});
  });
});

describe("selectedLineId", () => {
  const rows = [{ id: "alice" }, { id: "hermes" }, { id: "radius" }];
  it("checks the pick, then the provider match, then the saved default, then the first row", () => {
    expect(selectedLineId(rows, "hermes", "radius", "alice")).toBe("hermes");
    expect(selectedLineId(rows, undefined, "radius", "alice")).toBe("radius");
    expect(selectedLineId(rows, undefined, undefined, "radius")).toBe("radius");
    expect(selectedLineId(rows)).toBe("alice");
  });
  it("never checks an id the roster does not show", () => {
    expect(selectedLineId(rows, "gone", "also-gone", "gone-too")).toBe("alice");
  });
});

describe("modelChoiceWrites", () => {
  const saved = JSON.stringify([
    { id: "alice", name: "Alice of SIFTA Free", operator: "alice", provider: "ollama", model: "" },
    { id: "hermes", name: "Solar SIFTA Free", operator: "hermes", provider: "openrouter", model: "old/model" },
  ]);
  it("writes the selected saved line's own model, never the served default", () => {
    expect(modelChoiceWrites({ id: "hermes", provider: "openrouter" }, "new/model", saved)).toEqual({
      callLines: JSON.stringify([
        { id: "alice", name: "Alice of SIFTA Free", operator: "alice", provider: "ollama", model: "" },
        { id: "hermes", name: "Solar SIFTA Free", operator: "hermes", provider: "openrouter", model: "new/model" },
      ]),
    });
  });
  it("an automatic line (or none) writes the API-mode default with its provider", () => {
    expect(modelChoiceWrites({ id: "provider-nvidia", provider: "nvidia" }, "m", saved)).toEqual({ liveModel: "m", liveProviderId: "nvidia" });
    expect(modelChoiceWrites(undefined, "m", saved)).toEqual({ liveModel: "m" });
  });
});

describe("lineEchoFor", () => {
  it("accepts an in-call switch instead of bouncing it back to the old line", () => {
    // Regression: picking Radius mid-call sent set_line(radius), but the
    // echo was treated as a stale lobby pick and reverted to Alice.
    expect(lineEchoFor(false, "alice", "radius")).toEqual({ apply: true, resend: null });
  });

  it("re-applies a lobby pick once over the server's boot echo", () => {
    expect(lineEchoFor(true, "radius", "alice")).toEqual({ apply: false, resend: "radius" });
    // The echoed pick (or a rejected fallback) lands with no further re-send.
    expect(lineEchoFor(false, "radius", "radius")).toEqual({ apply: true, resend: null });
    expect(lineEchoFor(false, "radius", "alice")).toEqual({ apply: true, resend: null });
  });

  it("accepts the server's line when nothing was preselected", () => {
    expect(lineEchoFor(true, undefined, "alice")).toEqual({ apply: true, resend: null });
  });
});
