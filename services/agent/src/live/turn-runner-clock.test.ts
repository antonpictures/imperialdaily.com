// The local clock is answered in code: asking a model made it say it could
// not see a clock (and ask for the camera). A qualified question still goes
// to the model. Own data dir, like the other runner tests.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import type { ChatRequest } from "@companion/harness";

const dir = mkdtempSync(join(tmpdir(), "ol-clock-"));
process.env.OPENLIVE_HOME = dir;
process.env.ALICE_BUS_SOCK = "/nonexistent/alice-bus-clock-test.sock";

let calls = 0;
vi.mock("../turn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../turn.ts")>()),
  collectTurn: async (req: ChatRequest, emit: (e: { type: string; text?: string }) => unknown) => {
    calls++;
    const text = "Tokyo is nine hours ahead.";
    await emit({ type: "text_delta", text });
    return { text, reasoning: "", toolCalls: [], usage: { input: 1, output: 1 } };
  },
}));
vi.mock("@companion/harness", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@companion/harness")>()),
  streamProvider: (_p: unknown, _k: unknown, req: ChatRequest) => req,
}));
vi.mock("../providers.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../providers.js")>()),
  resolveLive: () => ({ provider: { keyless: true, protocol: "anthropic" }, model: "m", apiKey: null }),
  liveReasoning: () => ({}),
}));
vi.mock("../tool-images.js", () => ({ prepareToolImages: async (m: unknown) => m, takesImages: async () => true, readPictures: async () => "" }));

const { LiveTurnRunner } = await import("./turn-runner.ts");
const { ToolSet } = await import("../capabilities/dispatch.ts");
const { allowAll } = await import("../capabilities/approval.ts");
const { ASSISTANT_TOOLS } = await import("../capabilities/assistant.ts");

afterEach(() => { calls = 0; });

const runnerFor = (chatId: string) => new LiveTurnRunner(new ToolSet(ASSISTANT_TOOLS), {}, { approve: allowAll, chatId });

test("a code-answered reply announces its speaker first", async () => {
  const speakers: string[] = [];
  const runner = new LiveTurnRunner(new ToolSet(ASSISTANT_TOOLS), {}, { approve: allowAll, chatId: "clock-speaker-chat", onSpeaker: (id) => speakers.push(id) });
  const said: string[] = [];
  await runner.runTurn("what time is it?", [], (e: { type: string; text?: string }) => { if (e.type === "text_delta" && e.text) said.push(e.text); }, new AbortController().signal);
  expect(calls).toBe(0);
  expect(speakers).toEqual(["alice"]);
  expect(said.join("")).toMatch(/^It's \d{1,2}:\d{2}/);
});

test("a plain time question is answered from the clock, no model call", async () => {
  const runner = runnerFor("clock-code-chat");
  const said: string[] = [];
  await runner.runTurn("what time is it?", [], (e: { type: string; text?: string }) => { if (e.type === "text_delta" && e.text) said.push(e.text); }, new AbortController().signal);
  expect(calls).toBe(0);
  expect(said.join("")).toMatch(/^It's \d{1,2}:\d{2} (AM|PM)( \S+)?\.$/);
});

test("a shared screen picture cannot derail the time question", async () => {
  const runner = runnerFor("clock-frame-chat");
  const frame = [{ data: "aGVsbG8=", mime: "image/jpeg", source: "screen" as const }];
  const said: string[] = [];
  await runner.runTurn("what time is it?", frame, (e: { type: string; text?: string }) => { if (e.type === "text_delta" && e.text) said.push(e.text); }, new AbortController().signal);
  expect(calls).toBe(0);
  expect(said.join("")).toMatch(/^It's \d{1,2}:\d{2}/);
});

test("a qualified time question still goes to the model", async () => {
  const runner = runnerFor("clock-model-chat");
  const said: string[] = [];
  await runner.runTurn("what time is it in Tokyo?", [], (e: { type: string; text?: string }) => { if (e.type === "text_delta" && e.text) said.push(e.text); }, new AbortController().signal);
  expect(calls).toBe(1);
  expect(said.join("")).toContain("Tokyo");
});
