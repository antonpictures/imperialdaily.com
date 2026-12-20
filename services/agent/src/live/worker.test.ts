// A slow lookup's spoken cue must fill the wait, not land inside the answer.
import { expect, test, vi } from "vitest";
import type { SseEvent } from "@companion/shared";
import type { ResolvedLive } from "../providers.js";

const resolveLiveMock = vi.hoisted(() => vi.fn(() => ({ provider: { keyless: true, protocol: "anthropic" }, model: "m", apiKey: null })));
vi.mock("../providers.js", () => ({ resolveLive: resolveLiveMock }));
let step = 0;
vi.mock("../turn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../turn.ts")>()),
  collectTurn: async () => (step++ === 0
    ? { text: "", toolCalls: [{ id: "c1", name: "web_search", arguments: JSON.stringify({ query: "paris weather today" }) }] }
    : { text: "Sunny.", toolCalls: [] }),
}));
vi.mock("../capabilities/web.js", () => ({
  WORKER_TOOLS: [{ name: "web_search", description: "", parameters: { type: "object", properties: { query: { type: "string" } } }, execute: () => new Promise((r) => setTimeout(() => r({ content: [{ type: "text", text: "sunny" }], details: null }), 2000)) }],
}));
const { runWorker } = await import("./worker.ts");

test("a slow lookup is narrated out of band, never as reply text", async () => {
  vi.useFakeTimers();
  const events: SseEvent[] = [];
  const done = runWorker("weather in paris", async (e) => { events.push(e); }, new AbortController().signal);
  await vi.advanceTimersByTimeAsync(2500);
  expect(await done).toBe("Sunny.");
  expect(events).toEqual([{ type: "say", text: "Still searching for paris weather today." }]);
  vi.useRealTimers();
});

test("the lookup runs on the turn's brain when it is given, not the settings default", async () => {
  resolveLiveMock.mockClear();
  const brain = { provider: { id: "line", name: "Line", protocol: "openai-chat", baseURL: "http://line/v1", keyless: true }, model: "line-model", apiKey: null } as ResolvedLive;
  expect(await runWorker("weather in paris", () => {}, new AbortController().signal, brain)).toBe("Sunny.");
  expect(resolveLiveMock).not.toHaveBeenCalled();
});
