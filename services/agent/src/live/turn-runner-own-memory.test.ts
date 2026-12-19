// A host's own memory and the shared work journal both reach the prompt: a
// document Radius made on Cleopatra's line is remembered when Radius is asked
// about it on his own line, and his own MEMORY.md is loaded even solo.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test, vi } from "vitest";
import type { ChatRequest } from "@companion/harness";

const dir = mkdtempSync(join(tmpdir(), "ol-runner-mem-"));
process.env.OPENLIVE_HOME = dir;
process.env.OPENLIVE_CHARACTERS_DIR = join(dir, "characters");
process.env.ALICE_BUS_SOCK = "/nonexistent/alice-bus-test.sock";
mkdirSync(join(dir, "characters", "radius"), { recursive: true });
mkdirSync(join(dir, "characters", "alice"), { recursive: true });
writeFileSync(join(dir, "characters", "alice", "CHARACTER.md"), "---\nname: Alice\ndesk: Editor-in-chief\n---\n\nAlice body.\n");
writeFileSync(join(dir, "characters", "radius", "CHARACTER.md"), "---\nname: Radius\ndesk: Inference\n---\n\nRadius body.\n");

const asked: ChatRequest[] = [];
vi.mock("@companion/harness", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@companion/harness")>()),
  streamProvider: (p: { id?: string }, _k: unknown, req: ChatRequest) => { asked.push(structuredClone(req)); return req; },
}));
vi.mock("../turn.ts", async () => ({
  collectTurn: async (_req: ChatRequest, emit: (e: { type: string; text?: string }) => unknown) => {
    await emit({ type: "text_delta", text: "Okay." });
    return { text: "Okay.", reasoning: "", toolCalls: [] as never[], usage: { input: 1, output: 1 } };
  },
}));
vi.mock("../providers.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../providers.js")>()),
  resolveLive: () => ({ provider: { keyless: true, protocol: "anthropic" }, model: "m", apiKey: null }),
  resolveLiveFor: () => ({ provider: { keyless: true, protocol: "anthropic" }, model: "m", apiKey: null }),
  liveReady: (live: { model?: string; apiKey?: string | null; provider?: { keyless?: boolean } } | null) => !!live?.model && (!!live.apiKey || !!live.provider?.keyless),
  liveReasoning: () => ({}),
}));
vi.mock("../prompt.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../prompt.js")>()),
  buildLivePrompt: () => "SYSTEM",
  buildCompactLivePrompt: () => "COMPACT RULES",
  assistantName: () => "Alice",
}));
vi.mock("../tool-images.js", () => ({ prepareToolImages: async (m: unknown) => m, takesImages: async () => true, readPictures: async () => "MIRAGE-STUB-DESC" }));
vi.mock("../memory/notes.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../memory/notes.js")>()),
  rememberedName: () => "George",
}));

const { ToolSet } = await import("../capabilities/dispatch.ts");
const { allowAll } = await import("../capabilities/approval.ts");
const { LiveTurnRunner } = await import("./turn-runner.ts");
const { appendCharacterMemory } = await import("../characters/memory.ts");
const { appendWork } = await import("../memory/worklog.ts");

afterAll(() => {
  delete process.env.OPENLIVE_HOME;
  delete process.env.OPENLIVE_CHARACTERS_DIR;
  rmSync(dir, { recursive: true, force: true });
});

async function promptFor(runner: InstanceType<typeof LiveTurnRunner>, text: string): Promise<string> {
  asked.length = 0;
  await runner.runTurn(text, [], () => {}, new AbortController().signal);
  const sys = asked[0]?.messages[0];
  return sys && "text" in sys && typeof sys.text === "string" ? sys.text : "";
}

test("a host's own memory and the shared work journal reach the prompt on a solo call", async () => {
  const runner = new LiveTurnRunner(new ToolSet([]), {}, { approve: allowAll });
  // Nothing recorded yet: the solo prompt carries neither block.
  const empty = await promptFor(runner, "hello");
  expect(empty).toBe("SYSTEM");

  mkdirSync(join(dir, "characters", "alice"), { recursive: true });
  expect(appendCharacterMemory("alice", "Radius made the NIO briefing on Cleopatra's line.")).toBe(true);
  appendWork({ whoId: "radius", who: "Radius", title: "NIO Inc shareholder briefing", kind: "PDF", line: "Cleopatra starring Tiffany Rothman", at: "2026-12-19T20:00:00Z" });
  const sys = await promptFor(runner, "good morning, carry on");
  expect(sys).toContain("What you remember from earlier calls");
  expect(sys).toContain("Radius made the NIO briefing on Cleopatra's line.");
  expect(sys).toContain(`- Dec 19 · Radius made "NIO Inc shareholder briefing" (PDF) on the Cleopatra starring Tiffany Rothman line`);
});

test("a guest's own memory still rides their persona layer", async () => {
  const runner = new LiveTurnRunner(new ToolSet([]), {}, { approve: allowAll });
  runner.setParticipants(["alice", "radius"]);
  expect(runner.participantIds()).toEqual(["alice", "radius"]);
  expect(appendCharacterMemory("radius", "Radius likes short briefs.")).toBe(true);
  const sys = await promptFor(runner, "Radius, say hi to George");
  expect(sys).toContain("You are answering this one reply as Radius");
  expect(sys).toContain("Radius likes short briefs.");
});
