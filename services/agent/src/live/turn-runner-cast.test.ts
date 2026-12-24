// Multi-character calls: a guest's persona layers onto the per-turn system
// prompt for the reply she answers, the host chairs via a roster note, and
// a solo call's prompt stays byte-identical to before characters existed.
import { expect, test, vi } from "vitest";
import type { ChatRequest } from "@companion/harness";
import { ToolSet } from "../capabilities/dispatch.ts";
import { allowAll } from "../capabilities/approval.ts";
import { LiveTurnRunner } from "./turn-runner.ts";

process.env.ALICE_BUS_SOCK = "/nonexistent/alice-bus-test.sock";

const asked: ChatRequest[] = [];
const askedProviders: { id?: string }[] = [];
vi.mock("@companion/harness", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@companion/harness")>()),
  streamProvider: (p: { id?: string }, _k: unknown, req: ChatRequest) => { asked.push(structuredClone(req)); askedProviders.push(p); return req; },
}));
// One-shot: the model streams its reasoning outward in crumbs, the way a
// local model meeting a persona question did in the wild ("The" / " user is
// asking…" — the first chunk alone never matched the reasoning opener).
let chunkedLeak = false;
vi.mock("../turn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../turn.ts")>()),
  collectTurn: async (req: ChatRequest, emit: (e: { type: string; text?: string }) => unknown) => {
    if (chunkedLeak) {
      const chunks = ["The", " user is asking", " how to program it", " so I can give distinct personalities."];
      for (const text of chunks) await emit({ type: "text_delta", text });
      return { text: chunks.join(""), reasoning: "", toolCalls: [] as never[], usage: { input: 1, output: 1 } };
    }
    const text = "Here is what I found.";
    await emit({ type: "text_delta", text });
    return { text, reasoning: "", toolCalls: [] as never[], usage: { input: 1, output: 1 } };
  },
}));
vi.mock("../providers.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../providers.js")>()),
  resolveLive: () => ({ provider: { keyless: true, protocol: "anthropic" }, model: "m", apiKey: null }),
  resolveLiveFor: (providerId: string, model: string) => providerId === "opencode-go" && model === "iceman-contributor-free"
    ? { provider: { id: "opencode-go", name: "OpenCode Go", protocol: "openai-chat", baseURL: "https://opencode.ai/inference/go/openai/v1" }, model, apiKey: "test-go-key" }
    : null,
  resolveLiveWithDefault: async (providerId: string, model?: string) => providerId === "opencode-go"
    ? { provider: { id: "opencode-go", name: "OpenCode Go", protocol: "openai-chat", baseURL: "https://opencode.ai/inference/go/openai/v1" }, model: model || "iceman-contributor-free", apiKey: "test-go-key" }
    : null,
  hostedBrainForTurn: async () => null,
  liveReady: (live: { model?: string; apiKey?: string | null; provider?: { keyless?: boolean } } | null) => !!live?.model && (!!live.apiKey || !!live.provider?.keyless),
  liveReasoning: () => ({}),
}));
vi.mock("../prompt.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../prompt.ts")>()),
  buildLivePrompt: () => "SYSTEM",
  buildCompactLivePrompt: () => "COMPACT RULES",
  assistantName: () => "Alice",
}));
vi.mock("../tool-images.js", () => ({ prepareToolImages: async (m: unknown) => m, takesImages: async () => true, readPictures: async () => "MIRAGE-STUB-DESC" }));
vi.mock("../memory/notes.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../memory/notes.js")>()),
  rememberedName: () => "George",
}));
// One test db is shared by the whole run (the settings route test writes the
// real displayName), so this file only witnesses the write, never races it.
vi.mock("@companion/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@companion/db")>()),
  setSetting: vi.fn(async () => {}),
}));

const look = new ToolSet([{ name: "look", description: "", parameters: { type: "object", properties: {} }, execute: async () => ({ content: [{ type: "text", text: "seen" }], details: null }) }]);

async function ask(runner: LiveTurnRunner, text: string): Promise<string> {
  asked.length = 0;
  askedProviders.length = 0;
  await runner.runTurn(text, [], () => {}, new AbortController().signal);
  const sys = asked[0]?.messages[0];
  return sys && "text" in sys && typeof sys.text === "string" ? sys.text : "";
}

test("solo call: prompt is untouched; the host is announced for the transcript stamp", async () => {
  const speakers: string[] = [];
  const runner = new LiveTurnRunner(look, {}, { approve: allowAll, onSpeaker: (id) => speakers.push(id) });
  expect(await ask(runner, "Maria, check that number.")).toBe("SYSTEM");
  expect(speakers).toEqual(["alice"]);
});

test("a named guest answers in character; unnamed turns stick to her", async () => {
  const speakers: string[] = [];
  const runner = new LiveTurnRunner(look, {}, { approve: allowAll, onSpeaker: (id) => speakers.push(id) });
  runner.setParticipants(["alice", "maria", "bogus-id"]);
  const maria = await ask(runner, "Maria, check that number.");
  expect(maria).toContain("SYSTEM");
  expect(maria).toContain("answering this one reply as Jensen's Girlfriend Free");
  expect(maria).toContain("mother of the creator");
  const sticky = await ask(runner, "and the second figure?");
  expect(sticky).toContain("answering this one reply as Jensen's Girlfriend Free");
  expect(speakers).toEqual(["maria", "maria"]);
});

test("a character with its own brain answers on it; the host stays on the configured brain", async () => {
  const speakers: string[] = [];
  const runner = new LiveTurnRunner(look, {}, { approve: allowAll, onSpeaker: (id) => speakers.push(id) });
  runner.setParticipants(["alice", "opencode"]);
  const oc = await ask(runner, "OpenCode, say hello");
  expect(oc).toContain("answering this one reply as Cleopatra OC Free");
  expect(askedProviders[0]?.id).toBe("opencode-go");
  expect(asked[0]?.model).toBe("iceman-contributor-free");
  expect(asked[0]?.sessionId).toBeTruthy();
  const host = await ask(runner, "Alice, back to you");
  expect(host).not.toContain("answering this one reply as Cleopatra OC Free");
  expect(askedProviders[0]?.id).not.toBe("opencode-go");
  expect(asked[0]?.model).toBe("m");
  expect(speakers).toEqual(["opencode", "alice"]);
  // Bound, her card leaves the roster: the agent holds the floor itself.
  runner.setBoundAgentId("opencode");
  expect(runner.participantIds()).toEqual(["alice"]);
});

test("the host chairs with a roster note; removing guests restores solo", async () => {
  const speakers: string[] = [];
  const runner = new LiveTurnRunner(look, {}, { approve: allowAll, onSpeaker: (id) => speakers.push(id) });
  runner.setParticipants(["alice", "maria"]);
  const host = await ask(runner, "Alice, back to you");
  expect(host).toContain("Also on this call: Jensen's Girlfriend Free (Family desk)");
  expect(host).not.toContain("answering this one reply as Jensen's Girlfriend Free");
  runner.setParticipants(["alice"]);
  expect(await ask(runner, "Maria, check that number.")).toBe("SYSTEM");
  expect(speakers).toEqual(["alice", "alice"]);
});

test("a stated name becomes the display name the transcript stamps", async () => {
  const { setSetting } = await import("@companion/db");
  const runner = new LiveTurnRunner(look, {}, { approve: allowAll, chatId: "name-chat" });
  await ask(runner, "my name is George");
  expect(vi.mocked(setSetting)).toHaveBeenCalledWith("displayName", "George");
});

test("reasoning streamed in crumbs is swallowed whole, never spoken or stored", async () => {
  const runner = new LiveTurnRunner(look, {}, { approve: allowAll });
  const events: { type: string; text?: string }[] = [];
  chunkedLeak = true;
  try {
    await runner.runTurn("How do I program distinct personalities?", [], (e) => { events.push(e as never); }, new AbortController().signal);
  } finally { chunkedLeak = false; }
  const spoken = events.filter((e) => e.type === "text_delta").map((e) => e.text ?? "").join("");
  expect(spoken).not.toContain("user is asking");
  const msgs = (runner as unknown as { messages: { role: string; text?: string }[] }).messages;
  const last = [...msgs].reverse().find((m) => m.role === "assistant");
  expect(last?.text ?? "").not.toContain("user is asking");
});

test("a forced speaker answers whatever the words say, once", async () => {
  const speakers: string[] = [];
  const runner = new LiveTurnRunner(look, {}, { approve: allowAll, onSpeaker: (id) => speakers.push(id) });
  runner.setParticipants(["alice", "maria"]);
  runner.speakNextAs("maria");
  const forced = await ask(runner, "thanks all, moving on");
  expect(forced).toContain("answering this one reply as Jensen's Girlfriend Free");
  // One-shot: the next unnamed turn falls back to the sticky addressee.
  const after = await ask(runner, "and then?");
  expect(after).toContain("answering this one reply as Jensen's Girlfriend Free");
  expect(speakers).toEqual(["maria", "maria"]);
});

test("a newcomer's greeting speaks as the guest but does not take the floor", async () => {
  const speakers: string[] = [];
  const runner = new LiveTurnRunner(look, {}, { approve: allowAll, onSpeaker: (id) => speakers.push(id) });
  runner.setParticipants(["alice", "maria"]);
  runner.speakNextAs("maria");
  asked.length = 0;
  await runner.runTurn("Maria just joined this call.", [], () => {}, new AbortController().signal, undefined, true);
  const sys = asked[0]?.messages[0];
  expect(sys && "text" in sys && sys.text).toContain("answering this one reply as Jensen's Girlfriend Free");
  // The greeting is one-shot: the next unnamed turn is the host's again.
  const after = await ask(runner, "and then?");
  expect(after).not.toContain("answering this one reply as Jensen's Girlfriend Free");
  expect(speakers).toEqual(["maria", "alice"]);
});

test("forcing the host chairs instead of answering for the guest", async () => {
  const speakers: string[] = [];
  const runner = new LiveTurnRunner(look, {}, { approve: allowAll, onSpeaker: (id) => speakers.push(id) });
  runner.setParticipants(["alice", "maria"]);
  runner.speakNextAs("alice");
  const host = await ask(runner, "welcome Maria");
  expect(host).toContain("Also on this call");
  expect(host).not.toContain("answering this one reply as Jensen's Girlfriend Free");
  expect(speakers).toEqual(["alice"]);
});

test("a solo call with a roster knows the cast by name", async () => {
  const roster = { cast: () => [], participants: () => ["alice"], set: () => {} };
  const runner = new LiveTurnRunner(look, { callRoster: roster } as never, { approve: allowAll });
  const sys = await ask(runner, "bring Carlton on");
  expect(sys).toContain("Cast you can bring on with bring_character");
  // Every character -- including CLI-line operators -- can be brought on as a
  // guest on the leader's line.
  expect(sys).toContain("Carlton Free (Coding desk)");
  expect(sys).toContain("SpaceX Free (Coding desk)");
  expect(sys).toContain("Jensen's Girlfriend Free (Family desk)");
  expect(sys).toContain("Cleopatra OC Free (Coding desk)");
});

test("a non-Alice line's operator hosts solo, in her own name and persona", async () => {
  const speakers: string[] = [];
  const runner = new LiveTurnRunner(look, {}, { approve: allowAll, onSpeaker: (id) => speakers.push(id) });
  runner.setParticipants(["alice", "maria"]);
  runner.setLine("copilot");
  // The new host leads alone: Alice (and guests) leave until re-added.
  expect(runner.participantIds()).toEqual(["copilot"]);
  const sys = await ask(runner, "Hey — what can you do here?");
  // A CLI-agent line is answered by its bound coding agent, never by the
  // built-in runner's global model (which on desktop is local Ollama): with
  // no agent bound, the turn fails closed naming the agent to bind.
  expect(sys).toBe("");
  expect(asked).toHaveLength(0);
  expect(speakers).toEqual(["copilot"]);
});

test("with no roster (chat, Flow) the prompt names nobody", async () => {
  const runner = new LiveTurnRunner(look, {}, { approve: allowAll });
  const sys = await ask(runner, "bring Carlton on");
  expect(sys).not.toContain("Cast you can bring on");
});
