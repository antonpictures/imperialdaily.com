// A live turn streams each model step on its own and the session stores the turn as
// one text, so two steps' words must not run together: "On it.No workspace…".
import { expect, test, vi } from "vitest";
import type { ChatRequest, Message } from "@companion/harness";
import type { MessageBlock, SseEvent } from "@companion/shared";
import { foldBlock } from "../block-emit.ts";
import { ToolSet } from "../capabilities/dispatch.ts";
import { allowAll } from "../capabilities/approval.ts";
import { LiveTurnRunner, OUT_OF_STEPS, CAMERA_FRAME_LABEL, SCREEN_FRAME_LABEL, aliasCall, aliasChallenge, asksAboutView, asksAnything, cameraFaceFact, computeError, directNameQuestion, estimateRequestTokens, focusedSources, hammingHex, ideaTalk, sameView, sceneSentences, stepGap, turnDeadlineMs, turnStepBudget, unloadOllamaModel, viewSources, viewKey } from "./turn-runner.ts";

// These scenarios were written against the old 6-step cap; pin it here so
// their step-count expectations stay exact. Production defaults to 40
// steps + a 15-minute deadline (asserted in the budget test below).
process.env.ALICE_MAX_STEPS = "6";
// Hermetic bus: the runner reads sense lines from the bus daemon when one is
// listening, and a live Alice on this machine would leak real screen OCR and
// motion into stored-turn assertions.
process.env.ALICE_BUS_SOCK = "/nonexistent/alice-bus-test.sock";

// A model that calls a tool on every step it is allowed to, and calls one anyway
// when told not to, the worst a provider can do with the step cap.
const asked: ChatRequest[] = [];
// How the last, tool-free step goes: words, none, or an error over tool_choice "none".
let final: "speak" | "silent" | "reject" = "speak";
let protocol = "anthropic";
// One-shot: the first collectTurn answers with this text and no tool call,
// whatever the tools offered — a model that chose a filler reply over tools.
let fillerOnce: string | null = null;
// The next N collectTurn calls fail the way Ollama refuses an over-long
// request at its loaded context size.
let ctxRejects = 0;
// The next collectTurn call carrying images fails the way Ollama refuses a
// text-only model, once: the turn must come back without them.
let blindOnce = false;
// One-shot small-window overrides: a huge system prompt and a tiny verdict
// window, so the budgeter's floor-overflow path (compact rules, schemas
// dropped) can be exercised. Both reset in the test's finally.
let longSystem = false;
let verdictWindow: number | null = null;
// Whether the stubbed model takes pictures. Reset in the test's finally.
let mockSeesImages = true;
// The next collectTurn fails the way a dead Metal backend does, once.
let computeOnce = false;
vi.mock("@companion/harness", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@companion/harness")>()),
  streamProvider: (_p: unknown, _k: unknown, req: ChatRequest) => { asked.push(structuredClone(req)); return req; },
}));
vi.mock("../turn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../turn.ts")>()),
  collectTurn: async (req: ChatRequest, emit: (e: SseEvent) => unknown) => {
    if (ctxRejects > 0) {
      ctxRejects--;
      throw new Error('HTTP 400: {"error":{"message":"request (5939 tokens) exceeds the available context size (4096 tokens)"}}');
    }
    if (blindOnce && req.messages.some((m) => "images" in m && m.images?.length)) {
      blindOnce = false;
      throw new Error('HTTP 500: {"error":{"message":"image input is not supported - this model does not accept images"}}');
    }
    if (computeOnce) {
      computeOnce = false;
      throw new Error('HTTP 500: {"error":"llama-server chat error: map[code:500 message:Compute error. type:server_error]"}');
    }
    if (fillerOnce) {
      const text = fillerOnce;
      fillerOnce = null;
      await emit({ type: "text_delta", text });
      return { text, reasoning: "", toolCalls: [] as never[], usage: { input: 1, output: 1 } };
    }
    if (req.toolChoice === "none" && final === "reject") throw new Error("400 tool_choice none is not supported");
    const text = (req.toolChoice === "none" && final === "speak") || !req.tools.length ? "Here is what I found." : "";
    if (text) await emit({ type: "text_delta", text });
    return { text, reasoning: "", toolCalls: [{ id: `c${asked.length}`, name: "look", arguments: "{}" }], usage: { input: 1, output: 1 } };
  },
}));
vi.mock("../providers.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../providers.js")>()),
  resolveLive: () => ({ provider: { keyless: true, protocol }, model: "m", apiKey: null }),
  liveReasoning: () => ({}),
}));
vi.mock("../prompt.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../prompt.ts")>()), buildLivePrompt: () => (longSystem ? "x".repeat(30000) : "SYSTEM"), buildCompactLivePrompt: () => "COMPACT RULES\nYour name is Alice." }));
vi.mock("./contextBudget.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./contextBudget.ts")>()),
  harnessContextVerdict: async () => (verdictWindow ? { window: verdictWindow, used_tokens: 0, fraction: 0, should_compact: false, hard: false, via: "test" } : null),
}));
vi.mock("../tool-images.js", () => ({ prepareToolImages: async (m: Message[]) => m, takesImages: async () => mockSeesImages, readPictures: async () => "MIRAGE-STUB-DESC" }));
vi.mock("../memory/notes.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../memory/notes.js")>()),
  rememberedName: () => "George",
}));
const look = new ToolSet([{ name: "look", description: "", parameters: { type: "object", properties: {} }, execute: async () => ({ content: [{ type: "text", text: "seen" }], details: null }) }]);

test("keeps a space between two steps' text in the saved turn", () => {
  const blocks: MessageBlock[] = [];
  foldBlock(blocks, { type: "text_delta", text: "On it." });
  const next = "No workspace folder is set.";
  foldBlock(blocks, { type: "text_delta", text: stepGap("On it.", next) + next });
  expect(blocks).toEqual([{ type: "text", text: "On it. No workspace folder is set." }]);
});

test("adds nothing where the boundary already has whitespace or a side is empty", () => {
  expect(stepGap("On it. ", "Next")).toBe("");
  expect(stepGap("On it.", "\nNext")).toBe("");
  expect(stepGap("", "Next")).toBe("");
  expect(stepGap("On it.", "")).toBe("");
});

test("an alias challenge or bare alias call is answered as the served character", () => {
  const aliases = ["Elon", "Elon Musk", "SpaceX", "SpaceX Free", "Auto", "Cursor"];
  expect(aliasChallenge("You're not actually Elon Musk. You know that.", aliases)).toBe("Elon");
  expect(aliasChallenge("are you Elon?", aliases)).toBe("Elon");
  expect(aliasChallenge("you are not actually Cursor", aliases)).toBe("Cursor");
  expect(aliasChallenge("what's the weather?", aliases)).toBeUndefined();
  expect(aliasCall("Elon", aliases)).toBe(true);
  expect(aliasCall("Hey Elon?", aliases)).toBe(true);
  expect(aliasCall("Elon, are you there?", aliases)).toBe(false);
  expect(aliasCall("Elon Musk was on TV", aliases)).toBe(false);
  expect(aliasCall("Alice", aliases)).toBe(false);
});

test("an identity question is answered from memory without asking the model or the camera", async () => {
  expect(directNameQuestion("What is my name?")).toBe(true);
  expect(directNameQuestion("What is my name written on this badge?")).toBe(false);
  asked.length = 0;
  final = "speak";
  const events: SseEvent[] = [];
  const runner = new LiveTurnRunner(look, {}, { approve: allowAll });
  await runner.runTurn("What is my name?", [], (e) => { events.push(e); }, new AbortController().signal);
  expect(events.filter((e) => e.type === "text_delta")).toEqual([{ type: "text_delta", text: "You're George." }]);
  expect(asked).toHaveLength(0);
  expect((runner as unknown as { messages: Message[] }).messages.at(-1)).toMatchObject({ role: "assistant", text: "You're George." });
});

test("the same camera frame is sent again on an unrelated question, marked as already described", async () => {
  expect(asksAboutView("What is two plus two?")).toBe(false);
  expect(asksAboutView("Can you see me on camera?")).toBe(true);
  const frame = [{ data: "aGVsbG8=", mime: "image/jpeg", source: "camera" as const }];
  expect(viewKey(frame)).toBe(viewKey(frame));
  expect(viewKey(frame)).not.toBe(viewKey([{ ...frame[0]!, data: "b3RoZXI=" }]));
  // Perceptual: a moved cursor (2 bits) is the same view, a new scene is not,
  // even with identical bytes underneath.
  const hashed = (phash: string, data = "aGVsbG8=") => [{ data, mime: "image/jpeg", source: "screen" as const, phash }];
  expect(hammingHex("ffffffffffffffff", "fffffffffffffffc")).toBe(2);
  expect(hammingHex("ffffffffffffffff", "0000000000000000")).toBe(64);
  expect(hammingHex("zz", "zz")).toBeNull();
  expect(sameView(hashed("ffffffffffffffff"), hashed("fffffffffffffffc", "dGl0dGxl"))).toBe(true);
  expect(sameView(hashed("ffffffffffffffff"), hashed("0000000000000000"))).toBe(false);
  expect(sameView(hashed("ffffffffffffffff"), frame)).toBe(false); // hashless side falls back to bytes

  asked.length = 0;
  final = "speak";
  const runner = new LiveTurnRunner(look, {}, { approve: allowAll });
  await runner.runTurn("can you see me?", frame, () => {}, new AbortController().signal);
  expect(asked[0]!.messages.some((m) => m.images?.some((i) => i.data === "aGVsbG8="))).toBe(true);
  expect(asked[0]!.messages.some((m) => m.text?.includes("[One live picture attached: picture 1 is the live webcam"))).toBe(true);
  const mark = asked.length;
  await runner.runTurn("what is two plus two?", frame, () => {}, new AbortController().signal);
  const second = asked.slice(mark).find((r) => r.messages.some((m) => m.text?.includes("two plus two")))!;
  // Still sent - the model keeps its eyes on every turn - but told not to repeat itself.
  expect(second.messages.some((m) => m.images?.some((i) => i.data === "aGVsbG8="))).toBe(true);
  expect(second.messages.some((m) => m.text?.includes("Same live view as the last turn"))).toBe(true);
  expect(runner.stats).toEqual({ turns: 2, withImage: 2 });
});

test("turn notes stay factual: no stage directions about how to talk", async () => {
  const frame = [{ data: "aGVsbG8=", mime: "image/jpeg", source: "camera" as const }];
  asked.length = 0;
  final = "speak";
  const runner = new LiveTurnRunner(look, {}, { approve: allowAll });
  await runner.runTurn("can you see me?", frame, () => {}, new AbortController().signal);
  const currentOf = (needle: string) => {
    const req = asked.filter((r) => r.messages.some((m) => m.text?.includes(needle))).at(-1)!;
    const current = req.messages.filter((m) => m.role === "user" && !("transient" in m && m.transient)).at(-1)!;
    return "text" in current && typeof current.text === "string" ? current.text : "";
  };
  await runner.runTurn("I love her face", frame, () => {}, new AbortController().signal);
  const reacted = currentOf("I love her face");
  expect(reacted).toContain("[One live picture attached: picture 1 is the live webcam");
  expect(reacted).toContain("[Same live view as the last turn.]");
  expect(reacted).not.toContain("Continue the conversation");
  expect(reacted).not.toContain("Never open with");
  await runner.runTurn("what do you see?", frame, () => {}, new AbortController().signal);
  const askedNow = currentOf("what do you see?");
  expect(askedNow).toContain("[Same live view as the last turn.]");
  expect(askedNow).not.toContain("earlier turn or record");
});

test("a view question with no frame attached grabs one deterministically", async () => {
  asked.length = 0;
  final = "speak";
  const session = { share: { showing: () => "screen" as const, frame: async () => ({ data: "aGVsbG8=", mime: "image/jpeg" }) } };
  const runner = new LiveTurnRunner(look, session as never, { approve: allowAll });
  await runner.runTurn("what is on my screen right now?", [], () => {}, new AbortController().signal);
  expect(asked[0]!.messages.some((m) => m.images?.some((i) => i.data === "aGVsbG8="))).toBe(true);
});

test("a face in the camera keeps the view attached on unrelated turns", async () => {
  const frame = [{ data: "aGVsbG8=", mime: "image/jpeg", source: "camera" as const }];
  asked.length = 0;
  final = "speak";
  const session = { device: { detectFaces: async () => [{ x: 0, y: 0, width: 10, height: 10, confidence: 0.9, feature: [1, 2, 3] }] } };
  const runner = new LiveTurnRunner(look, session as never, { approve: allowAll });
  await runner.runTurn("can you see me?", frame, () => {}, new AbortController().signal);
  const mark = asked.length;
  await runner.runTurn("what is two plus two?", frame, () => {}, new AbortController().signal);
  const second = asked.slice(mark).find((r) => r.messages.some((m) => m.text?.includes("two plus two")))!;
  expect(second.messages.some((m) => m.images?.some((i) => i.data === "aGVsbG8="))).toBe(true);
  expect(runner.stats).toEqual({ turns: 2, withImage: 2 });
});

test("a text-only model with the camera on answers without the picture, once", async () => {
  const frame = [{ data: "aGVsbG8=", mime: "image/jpeg", source: "camera" as const }];
  asked.length = 0;
  final = "speak";
  blindOnce = true;
  const events: SseEvent[] = [];
  const runner = new LiveTurnRunner(look, {}, { approve: allowAll });
  await runner.runTurn("can you see me?", frame, (e) => { events.push(e); }, new AbortController().signal);
  // The frame went first; the provider refused it; the retry carried words only.
  expect(asked.some((r) => r.messages.some((m) => m.images?.length))).toBe(true);
  expect(asked.at(-1)!.messages.some((m) => m.images?.length)).toBe(false);
  expect(events.some((e) => e.type === "say" && /can't see images/.test(e.text))).toBe(true);
  expect(events.some((e) => e.type === "error")).toBe(false);
  // The rest of the call does not try again.
  const mark = asked.length;
  await runner.runTurn("can you see me now?", frame, () => {}, new AbortController().signal);
  expect(asked.slice(mark).length).toBeGreaterThan(0);
  expect(asked.slice(mark).every((r) => !r.messages.some((m) => m.images?.length))).toBe(true);
});

test("a Metal compute error unloads and retries the step once instead of failing the turn", async () => {
  expect(computeError(new Error('{"error":"llama-server chat error: map[code:500 message:Compute error."}'))).toBe(true);
  expect(computeError(new Error("some other failure"))).toBe(false);
  asked.length = 0;
  final = "speak";
  computeOnce = true;
  const events: SseEvent[] = [];
  try {
    await new LiveTurnRunner(look, {}, { approve: allowAll }).runTurn("hello there", [], (e) => { events.push(e); }, new AbortController().signal);
  } finally {
    computeOnce = false;
  }
  // First attempt died, the retry (fresh backend) carried the turn to words.
  expect(asked.length).toBeGreaterThan(1);
  expect(events.filter((e) => e.type === "error")).toEqual([]);
  expect(events.filter((e) => e.type === "text_delta").map((e) => e.text)).toContain("Here is what I found.");
});

test("unloadOllamaModel posts keep_alive 0 to the local generate endpoint only", async () => {
  const calls: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    calls.push(`${String(url)} ${String(init?.body ?? "")}`);
    return new Response("{}", { status: 200 });
  }));
  try {
    await unloadOllamaModel({ id: "ollama", baseURL: "http://ollama.test:11434/v1" } as never, "some-model");
    expect(calls).toEqual([expect.stringContaining("http://ollama.test:11434/api/generate")]);
    expect(calls[0]).toContain('"keep_alive":0');
    calls.length = 0;
    await unloadOllamaModel({ id: "openai", baseURL: "https://api.openai.com/v1" } as never, "some-model");
    expect(calls).toEqual([]);
  } finally {
    vi.unstubAllGlobals();
  }
});

test("the call's prompt gains one language line outside English, and stays byte-identical in it", async () => {
  const { withLanguage } = await import("../prompt.ts");
  expect(withLanguage("PROMPT")).toBe("PROMPT");
  expect(withLanguage("PROMPT", "en")).toBe("PROMPT");
  expect(withLanguage("PROMPT", "ko")).toBe("PROMPT\n\n---\nAlways reply in Korean.");
  expect(withLanguage("PROMPT", "uk")).toBe("PROMPT\n\n---\nAlways reply in Ukrainian.");
  expect(withLanguage("PROMPT", "ru")).toBe("PROMPT\n\n---\nAlways reply in Russian.");
});

test("a turn that spends its tool budget still ends in a spoken reply, with every call answered", async () => {
  asked.length = 0;
  final = "speak";
  const events: SseEvent[] = [];
  const runner = new LiveTurnRunner(look, {}, { approve: allowAll });
  await runner.runTurn("dig into it", [], (e) => { events.push(e); }, new AbortController().signal);
  expect(asked.map((r) => r.toolChoice)).toEqual([...Array(6).fill(undefined), "none"]);
  expect(asked.at(-1)!.tools.map((t) => t.name)).toEqual(["look"]);
  expect(events.filter((e) => e.type === "text_delta")).toEqual([{ type: "text_delta", text: "Here is what I found." }]);
  const messages = (runner as unknown as { messages: Message[] }).messages;
  expect(messages.at(-1)).toMatchObject({ role: "assistant", text: "Here is what I found.", toolCalls: undefined });
  const called = messages.flatMap((m) => (m.role === "assistant" ? m.toolCalls ?? [] : []).map((c) => c.id));
  const answered = messages.flatMap((m) => (m.role === "tool" ? [m.callId] : []));
  expect(answered).toEqual(called);
  expect(called).toHaveLength(6);
});

const spentTurn = async (how: typeof final, via = "anthropic") => {
  asked.length = 0;
  final = how;
  protocol = via;
  const events: SseEvent[] = [];
  const runner = new LiveTurnRunner(look, {}, { approve: allowAll });
  try { await runner.runTurn("dig into it", [], (e) => { events.push(e); }, new AbortController().signal); }
  finally { final = "speak"; protocol = "anthropic"; }
  const spoken = events.flatMap((e) => (e.type === "text_delta" ? [e.text] : []));
  return { spoken, errors: events.filter((e) => e.type === "error"), last: (runner as unknown as { messages: Message[] }).messages.at(-1)! };
};

test("the step budget defaults to 40 steps and a 15-minute deadline, env-tunable", () => {
  const prevSteps = process.env.ALICE_MAX_STEPS;
  const prevDeadline = process.env.ALICE_TURN_DEADLINE_MS;
  try {
    delete process.env.ALICE_MAX_STEPS;
    delete process.env.ALICE_TURN_DEADLINE_MS;
    expect(turnStepBudget()).toBe(40);
    expect(turnDeadlineMs()).toBe(900_000);
    process.env.ALICE_MAX_STEPS = "3";
    expect(turnStepBudget()).toBe(3);
    process.env.ALICE_MAX_STEPS = "0"; // nonsense falls back to the default
    expect(turnStepBudget()).toBe(40);
  } finally {
    if (prevSteps === undefined) delete process.env.ALICE_MAX_STEPS; else process.env.ALICE_MAX_STEPS = prevSteps;
    if (prevDeadline === undefined) delete process.env.ALICE_TURN_DEADLINE_MS; else process.env.ALICE_TURN_DEADLINE_MS = prevDeadline;
  }
});

test("a last step that still says nothing ends in a short spoken line", async () => {
  const { spoken, last } = await spentTurn("silent");
  expect(spoken).toEqual([OUT_OF_STEPS]);
  expect(last).toMatchObject({ role: "assistant", text: OUT_OF_STEPS, toolCalls: undefined });
});

test("a provider that refuses tool_choice none is asked once more without tools, where that is valid", async () => {
  const { spoken, errors, last } = await spentTurn("reject", "openai-chat");
  expect(asked.map((r) => [r.toolChoice, r.tools.length])).toEqual([...Array(6).fill([undefined, 1]), ["none", 1], [undefined, 0]]);
  expect(spoken).toEqual(["Here is what I found."]);
  expect(errors).toEqual([]);
  expect(last).toMatchObject({ role: "assistant", text: "Here is what I found." });
});

test("over Anthropic, with tool calls in the history, a refusal is not retried without tools, and the line is spoken", async () => {
  const { spoken, errors } = await spentTurn("reject");
  expect(asked).toHaveLength(7);
  expect(spoken).toEqual([OUT_OF_STEPS]);
  expect(errors).toEqual([]);
});

test("sends only the newest three tool pictures, however many steps took one", async () => {
  asked.length = 0;
  final = "speak";
  const shooting = new ToolSet([{ name: "look", description: "", parameters: { type: "object", properties: {} }, execute: async () => ({ content: [{ type: "text", text: "seen" }, { type: "image", data: "PNG", mime: "image/png" }], details: null }) }]);
  const runner = new LiveTurnRunner(shooting, {}, { approve: allowAll });
  await runner.runTurn("click through it", [], () => {}, new AbortController().signal);
  const pictures = (r: ChatRequest) => r.messages.filter((m) => m.role === "tool" && m.images?.length).length;
  expect(asked.map(pictures)).toEqual([0, 1, 2, 3, 3, 3, 3]);
  expect(asked.at(-1)!.messages.filter((m) => m.role === "tool").map((m) => (m as { result: string }).result)).toEqual([
    ...Array(3).fill("seen\n[screenshot removed]"), ...Array(3).fill("seen"),
  ]);
});

test("keeps window state out of the stored turn and sends only the newest after it, every step", async () => {
  asked.length = 0;
  final = "speak";
  let n = 0;
  const watching = new ToolSet([{
    name: "look", description: "", parameters: { type: "object", properties: {} },
    execute: async () => { n++; return { content: [{ type: "text", text: "Done." }], state: [{ type: "text", text: `tree ${n}` }, { type: "image", data: `JPG${n}`, mime: "image/jpeg" }], details: null }; },
  }]);
  const runner = new LiveTurnRunner(watching, {}, { approve: allowAll });
  await runner.runTurn("click through it", [], () => {}, new AbortController().signal);
  const tails = asked.map((r) => r.messages.at(-1)!).map((m) => (m.role === "user" && m.transient ? m : null));
  expect(tails[0]).toBeNull();
  expect(tails.slice(1).map((m) => [/tree (\d+)/.exec(m!.text)?.[1], m!.images?.map((i) => i.data)])).toEqual(
    [1, 2, 3, 4, 5, 6].map((i) => [String(i), [`JPG${i}`]]),
  );
  // Each request repeats the one before it, tail aside, byte for byte.
  const kept = (r: ChatRequest) => r.messages.filter((m) => !(m.role === "user" && m.transient));
  for (let i = 1; i < asked.length; i++) {
    expect(JSON.stringify(kept(asked[i]!).slice(0, kept(asked[i - 1]!).length))).toBe(JSON.stringify(kept(asked[i - 1]!)));
  }
  const stored = JSON.stringify((runner as unknown as { messages: Message[] }).messages);
  expect(stored).not.toMatch(/tree \d|JPG/);
});

const screen = (n: number) => [{ data: `SCR${n}`, mime: "image/jpeg", source: "screen" as const }];
const transients = (r: ChatRequest) => r.messages.filter((m) => m.role === "user" && m.transient);
const stored = (runner: LiveTurnRunner) => (runner as unknown as { messages: Message[] }).messages;

test("a shared screen never enters the stored turns: each request repeats the last byte for byte, and shows only this turn's frame", async () => {
  asked.length = 0;
  final = "speak";
  const runner = new LiveTurnRunner(look, {}, { approve: allowAll });
  const turns: number[] = [];
  for (let n = 1; n <= 3; n++) {
    await runner.runTurn(`turn ${n}`, screen(n), () => {}, new AbortController().signal);
    turns.push(asked.length);
  }
  const kept = (r: ChatRequest) => r.messages.filter((m) => !(m.role === "user" && m.transient));
  for (let i = 1; i < asked.length; i++) {
    expect(JSON.stringify(kept(asked[i]!).slice(0, kept(asked[i - 1]!).length))).toBe(JSON.stringify(kept(asked[i - 1]!)));
  }
  // One transient per request, with one frame: the newest the user shared.
  const frameOf = (i: number) => turns.findIndex((end) => i < end) + 1;
  asked.forEach((r, i) => {
    expect(transients(r)).toHaveLength(1);
    expect(transients(r)[0]!.images).toEqual([{ data: `SCR${frameOf(i)}`, mime: "image/jpeg", label: SCREEN_FRAME_LABEL }]);
    expect(JSON.stringify(kept(r))).not.toMatch(/SCR\d/);
  });
  // As the last request had them: the history cap cuts the first turn after it.
  // The clock stamp is per turn, so it is stripped before the comparison.
  expect(kept(asked.at(-1)!).filter((m) => m.role === "user").map((m) => (m as { text: string }).text.replace(/\n\n\[Now: [^\]]*\]/, ""))).toEqual(
    [1, 2, 3].map((n) => `turn ${n}\n\n[The person talking to you is George.]\n\n[One live picture attached: picture 1 is the shared screen (their computer display).]`),
  );
});

test("once the share stops, no frame is sent, and the earlier turns are untouched", async () => {
  asked.length = 0;
  const runner = new LiveTurnRunner(look, {}, { approve: allowAll });
  await runner.runTurn("look at this", screen(1), () => {}, new AbortController().signal);
  const before = JSON.stringify(stored(runner));
  const from = asked.length;
  await runner.runTurn("never mind", [], () => {}, new AbortController().signal);
  const reqs = asked.slice(from);
  // Seven steps, no transient tail and no frame; then one plain-word retry:
  // the mock's closing line repeats turn one's verbatim, the guard drops it,
  // and the retry asks again without tools. Still no image anywhere.
  expect(reqs.slice(0, 7).map((r) => transients(r).length)).toEqual(Array(7).fill(0));
  expect(reqs.flatMap((r) => r.messages.flatMap((m) => ("images" in m && Array.isArray(m.images) ? m.images : [])))).toEqual([]);
  expect(reqs).toHaveLength(8);
  expect(JSON.stringify(stored(runner)).startsWith(before.slice(0, -1))).toBe(true);
});

test("an attached image stays on its turn for good, apart from the live view", async () => {
  asked.length = 0;
  const runner = new LiveTurnRunner(look, {}, { approve: allowAll });
  await runner.runTurn("this one", [{ data: "ATT", mime: "image/png", source: "attachment" }, ...screen(1)], () => {}, new AbortController().signal);
  await runner.runTurn("and now", screen(2), () => {}, new AbortController().signal);
  expect(stored(runner).find((m) => m.role === "user")).toMatchObject({ images: [{ data: "ATT", mime: "image/png", label: "This picture is an image attached to this message." }] });
  expect(transients(asked.at(-1)!)[0]!.images).toEqual([{ data: "SCR2", mime: "image/jpeg", label: SCREEN_FRAME_LABEL }]);
});

test("the shared view and the window state ride in one transient message, the view first", async () => {
  asked.length = 0;
  let n = 0;
  const watching = new ToolSet([{
    name: "look", description: "", parameters: { type: "object", properties: {} },
    execute: async () => { n++; return { content: [{ type: "text", text: "Done." }], state: [{ type: "text", text: `tree ${n}` }, { type: "image", data: `JPG${n}`, mime: "image/jpeg" }], details: null }; },
  }]);
  const runner = new LiveTurnRunner(watching, {}, { approve: allowAll });
  await runner.runTurn("click through it", screen(1), () => {}, new AbortController().signal);
  expect(asked.map((r) => transients(r).length)).toEqual(Array(7).fill(1));
  expect(transients(asked[0]!)[0]!.images!.map((i) => i.data)).toEqual(["SCR1"]);
  const tail = transients(asked.at(-1)!)[0]!;
  expect(tail.images!.map((i) => i.data)).toEqual(["SCR1", "JPG6"]);
  expect(tail.text).toMatch(/The newest window state, left by look[^]*tree 6$/);
});

test("a call that can schedule is told the local time after the conversation, never in its stored turns or system prompt", async () => {
  asked.length = 0;
  final = "speak";
  const scheduling = new ToolSet([{ ...look.list[0]!, group: "reminders" }]);
  const runner = new LiveTurnRunner(scheduling, {}, { approve: allowAll });
  await runner.runTurn("remind me at six", [], () => {}, new AbortController().signal);
  expect(asked.length).toBeGreaterThan(1);
  for (const r of asked) {
    expect(transients(r)).toHaveLength(1);
    expect(transients(r)[0]!.text).toMatch(/^It is now \d{1,2}:\d{2} [AP]M on \w+day, /);
    expect(r.messages[0]).toEqual(asked[0]!.messages[0]);
  }
  expect(JSON.stringify(stored(runner))).not.toContain("It is now");
});

test("every live source goes to the model, camera first, whatever the turn says", () => {
  const cam = { data: "Y2FtZXJh", mime: "image/jpeg", source: "camera" as const };
  const scr = { data: "c2NyZWVu", mime: "image/jpeg", source: "screen" as const };
  // Both on: both sent. The model decides from the conversation what it is about.
  for (const text of ["oh god look at that", "what's on my screen", "how do I look?", "what am I doing?", "hello"]) {
    expect(viewSources([cam, scr])).toEqual(["camera", "screen"]);
  }
  expect(viewSources([cam])).toEqual(["camera"]);
  expect(viewSources([scr])).toEqual(["screen"]);
  expect(viewSources([])).toEqual([]);
});

test("a statement about the live webcam still attaches the camera frame", async () => {
  const cam = { data: "CAM", mime: "image/jpeg", source: "camera" as const };
  for (const text of ["I'm gonna see me.", "Yeah, but I should have my webcam.", "That is not true. The camera is turned on and she's not the word of it."]) {
    asked.length = 0;
    final = "speak";
    const runner = new LiveTurnRunner(look, {}, { approve: allowAll });
    await runner.runTurn(text, [cam], () => {}, new AbortController().signal);
    const images = asked[0]!.messages.flatMap((m) => ("images" in m && Array.isArray(m.images) ? m.images : []));
    const note = asked[0]!.messages.flatMap((m) => ("text" in m && typeof m.text === "string" ? [m.text] : [])).join("\n");
    expect(images.length, text).toBe(1);
    expect(note, text).toContain("[One live picture attached: picture 1 is the live webcam");
    expect(note, text).not.toContain("Nothing visual is being sent this turn");
  }
  expect(ideaTalk("Yeah, but I should have my webcam.")).toBe(false);
  expect(ideaTalk("I should share my screen")).toBe(false);
  expect(ideaTalk("what if you could see my heartbeat")).toBe(true);
  expect(ideaTalk("maybe someday the camera reads my pulse")).toBe(true);
});

test("a question that names one source sends one picture: screen words the screen, self words the camera", () => {
  const both = ["camera", "screen"] as const;
  // Names the screen: only the screen, even with the camera on.
  for (const text of ["can you see the screen I'm sharing?", "what's on this page?", "read the terminal window"]) {
    expect(focusedSources(text, both)).toEqual(["screen"]);
  }
  // Names the owner's own image: only the camera.
  for (const text of ["what am I wearing?", "how do I look?", "am I on camera?", "look at my belt"]) {
    expect(focusedSources(text, both)).toEqual(["camera"]);
  }
  // Names neither (or both): everything shared, for awareness.
  for (const text of ["hello", "what is that?", "how do I look, and what's on my screen?"]) {
    expect(focusedSources(text, both)).toEqual(["camera", "screen"]);
  }
  // Names a source that is not shared: nothing is sent, so the turn can say so.
  expect(focusedSources("what's on my screen?", ["camera"])).toEqual([]);
  expect(focusedSources("how do I look?", ["screen"])).toEqual([]);
  expect(focusedSources("hello", [])).toEqual([]);
});

test("the request estimate charges text by length and each picture at its encoder cost", () => {
  expect(estimateRequestTokens(0)).toBe(0);
  expect(estimateRequestTokens(350)).toBe(100);
  expect(estimateRequestTokens(350, 1)).toBe(100 + 1200);
  expect(estimateRequestTokens(10, 2)).toBeGreaterThan(2400);
});

test("a window too small for the floor sends compact rules and no tool schemas, stored system untouched", async () => {
  const cam = { data: "Y2FtZXJh", mime: "image/jpeg", source: "camera" as const };
  const scr = { data: "c2NyZWVu", mime: "image/jpeg", source: "screen" as const };
  asked.length = 0;
  final = "speak";
  longSystem = true;
  verdictWindow = 1024;
  let runner!: LiveTurnRunner;
  try {
    runner = new LiveTurnRunner(look, {}, { approve: allowAll });
    await runner.runTurn("what's on my screen?", [cam, scr], () => {}, new AbortController().signal);
  } finally {
    longSystem = false;
    verdictWindow = null;
  }
  const req = asked[0]!;
  // The compact rules ride this request only, and the schemas go before the
  // picture does on a view turn in a window this small.
  expect((req.messages[0] as { text: string }).text).toContain("COMPACT RULES");
  // No tools this turn: she is told so plainly, never left to claim she has
  // no search/web ability in general.
  expect((req.messages[0] as { text: string }).text).toContain("No tools are available on this turn");
  expect(req.tools).toEqual([]);
  const images = req.messages.flatMap((m) => ("images" in m && Array.isArray(m.images) ? m.images.map((i) => i.data) : []));
  expect(images).toEqual(["c2NyZWVu"]); // the asked source, kept
  // The stored system message is never rewritten by the per-request shrink.
  expect(((runner as unknown as { messages: Message[] }).messages[0] as { text: string }).text).toHaveLength(30000);
});

test("a tiny-window compact request keeps the speaker's persona", async () => {
  asked.length = 0;
  final = "speak";
  longSystem = true;
  verdictWindow = 1024;
  try {
    const runner = new LiveTurnRunner(look, {}, { approve: allowAll });
    runner.setParticipants(["alice", "hermes"]);
    runner.speakNextAs("hermes");
    await runner.runTurn("tell me about rockets", [], () => {}, new AbortController().signal);
  } finally {
    longSystem = false;
    verdictWindow = null;
  }
  const sys = (asked[0]!.messages[0] as { text: string }).text;
  expect(sys).toContain("COMPACT RULES");
  expect(sys).toContain("Your name is Solar SIFTA Free.");
  expect(sys).toContain("Stay in character as Solar SIFTA Free");
  expect(sys).toContain("Also answers to: Solar");
  expect(sys).toContain("Never say you are a model, an AI, or just a computer");
});

test("a window too small for every schema keeps the core tools (delegate survives), with their guidelines", async () => {
  const mk = (name: string, description: string, guidelines?: string[]) => ({
    name, description, parameters: { type: "object" as const, properties: {} },
    ...(guidelines ? { promptGuidelines: guidelines } : {}),
    execute: async () => ({ content: [{ type: "text" as const, text: "done" }], details: null }),
  });
  const tools = new ToolSet([
    mk("delegate", "delegate web work", ["Delegate web work with `delegate`."]),
    mk("look", "look at the screen"),
    mk("screenshot", "take a screenshot"),
    mk("huge_tool", "x".repeat(20000)),
  ]);
  asked.length = 0;
  final = "speak";
  longSystem = true;
  verdictWindow = 1024;
  try {
    await new LiveTurnRunner(tools as never, {}, { approve: allowAll }).runTurn("search the web for the news", [], () => {}, new AbortController().signal);
  } finally {
    longSystem = false;
    verdictWindow = null;
  }
  const req = asked[0]!;
  expect(req.messages[0]).toMatchObject({ role: "system" });
  expect((req.messages[0] as { text: string }).text).toContain("Delegate web work with `delegate`.");
  expect(req.tools.map((t) => t.name)).toEqual(["delegate", "look", "screenshot"]);
});

test("a blind model's live frame rides as described text, never as pixels", async () => {
  const cam = { data: "Y2FtZXJh", mime: "image/jpeg", source: "camera" as const };
  asked.length = 0;
  final = "speak";
  mockSeesImages = false;
  try {
    await new LiveTurnRunner(look, {}, { approve: allowAll }).runTurn("can you see me?", [cam], () => {}, new AbortController().signal);
  } finally {
    mockSeesImages = true;
  }
  const req = asked[0]!;
  const images = req.messages.flatMap((m) => ("images" in m && Array.isArray(m.images) ? m.images : []));
  expect(images).toEqual([]);
  const note = req.messages.flatMap((m) => ("text" in m && typeof m.text === "string" ? [m.text] : [])).join("\n");
  expect(note).toContain("MIRAGE-STUB-DESC");
});

test("the request carries every live frame, webcam first and labelled, whatever order they arrived in", async () => {
  const cam = { data: "Y2FtZXJh", mime: "image/jpeg", source: "camera" as const };
  const scr = { data: "c2NyZWVu", mime: "image/jpeg", source: "screen" as const };
  asked.length = 0;
  final = "speak";
  const runner = new LiveTurnRunner(look, {}, { approve: allowAll });
  await runner.runTurn("what is that", [scr, cam], () => {}, new AbortController().signal);
  const req = asked[0]!;
  const images = req.messages.flatMap((m) => ("images" in m && Array.isArray(m.images) ? m.images : []));
  expect(images.map((i) => i.data)).toEqual(["Y2FtZXJh", "c2NyZWVu"]); // both sources, nothing hidden, canonical order
  expect(images.map((i) => i.label)).toEqual([CAMERA_FRAME_LABEL, SCREEN_FRAME_LABEL]);
  const note = req.messages.flatMap((m) => ("text" in m && typeof m.text === "string" ? [m.text] : [])).join("\n");
  expect(note).toContain("[2 live pictures attached: picture 1 is the live webcam"); // factual context, no stage directions
  expect(note).not.toContain("Never mix the two up");
});

test("camera detection is stated as a measurement, not a description", async () => {
  expect(cameraFaceFact([])).toContain("no face detected in the webcam picture");
  expect(cameraFaceFact([{ feature: [0, 0] }], [{ feature: [0, 0] }])).toContain("matching the owner's saved face print (distance 0.00)");
  expect(cameraFaceFact([{ feature: [3, 4] }], [{ feature: [0, 0] }])).toContain("none matches the owner's saved face print");
  expect(cameraFaceFact([{ feature: [3, 4] }])).toContain("does not identify who it is");

  const cam = { data: "CAM", mime: "image/jpeg", source: "camera" as const };
  const scr = { data: "SCR", mime: "image/jpeg", source: "screen" as const };
  const seen: string[] = [];
  const session = { device: { detectFaces: async (data: string) => { seen.push(data); return []; } } };
  asked.length = 0;
  final = "speak";
  const runner = new LiveTurnRunner(look, session as never, { approve: allowAll });
  await runner.runTurn("what do you see?", [cam, scr], () => {}, new AbortController().signal);
  const note = asked[0]!.messages.flatMap((m) => ("text" in m && typeof m.text === "string" ? [m.text] : [])).join("\n");
  expect(note).toContain("[Camera detection: no face detected in the webcam picture");
  // The same webcam frame is measured once; the line still rides the next turn.
  const mark = asked.length;
  await runner.runTurn("and now?", [cam, scr], () => {}, new AbortController().signal);
  expect(seen.filter((d) => d === "CAM")).toHaveLength(1);
  const later = asked.slice(mark).find((r) => r.messages.some((m) => m.text?.includes("and now?")))!;
  expect(later.messages.flatMap((m) => ("text" in m && typeof m.text === "string" ? [m.text] : [])).join("\n")).toContain("no face detected in the webcam picture");
});

test("'remember my face' enrolls the owner print the camera line matches against", async () => {
  const feature = Array(16).fill(0.1);
  const cam = { data: "OWNERFACE", mime: "image/jpeg", source: "camera" as const };
  const session = { device: { detectFaces: async () => [{ x: 0, y: 0, width: 10, height: 10, confidence: 0.9, feature }] } };
  asked.length = 0;
  final = "speak";
  const runner = new LiveTurnRunner(look, session as never, { approve: allowAll });
  const events: SseEvent[] = [];
  await runner.runTurn("remember my face", [cam], (e) => { events.push(e); }, new AbortController().signal);
  expect(events.flatMap((e) => (e.type === "text_delta" ? [e.text] : []))).toEqual(["I've noted your face."]);
  const { readPeopleIndex } = await import("@companion/db");
  const owner = readPeopleIndex().find((p) => p.kind === "owner");
  expect(owner?.prints.length).toBeGreaterThan(0);
  const mark = asked.length;
  await runner.runTurn("what do you see?", [cam], () => {}, new AbortController().signal);
  const note = asked.slice(mark).find((r) => r.messages.some((m) => m.text?.includes("what do you see?")))!;
  expect(note.messages.flatMap((m) => ("text" in m && typeof m.text === "string" ? [m.text] : [])).join("\n")).toContain("matching the owner's saved face print (distance 0.00)");
});

test("a webcam/screen mix-up the owner calls out stays corrected for the rest of the call", async () => {
  const cam = { data: "CAM", mime: "image/jpeg", source: "camera" as const };
  const scr = { data: "SCR", mime: "image/jpeg", source: "screen" as const };
  asked.length = 0;
  final = "speak";
  const runner = new LiveTurnRunner(look, {}, { approve: allowAll });
  await runner.runTurn("what do you see?", [cam, scr], () => {}, new AbortController().signal);
  await runner.runTurn("you mixed me and her", [cam, scr], () => {}, new AbortController().signal);
  const mark = asked.length;
  await runner.runTurn("what is that?", [cam, scr], () => {}, new AbortController().signal);
  const later = asked.slice(mark).find((r) => r.messages.some((m) => m.text?.includes("what is that?")))!;
  const note = later.messages.flatMap((m) => ("text" in m && typeof m.text === "string" ? [m.text] : [])).join("\n");
  expect(note).toContain('the owner corrected your description of the view, in his words: "you mixed me and her"');
  expect(note).toContain("do not repeat the corrected claim");
});

test("a moving shared screen is called moving; a still one is never called a video", async () => {
  const scr = { data: "c2NyZWVu", mime: "image/jpeg", source: "screen" as const, phash: "ffffffffffffffff", motion: true };
  asked.length = 0;
  final = "speak";
  await new LiveTurnRunner(look, {}, { approve: allowAll }).runTurn("what's happening", [scr], () => {}, new AbortController().signal);
  const note = asked[0]!.messages.flatMap((m) => ("text" in m && typeof m.text === "string" ? [m.text] : [])).join("\n");
  expect(note).toContain("moving");
  const still = { ...scr, motion: undefined };
  asked.length = 0;
  await new LiveTurnRunner(look, {}, { approve: allowAll }).runTurn("what's happening", [still], () => {}, new AbortController().signal);
  const note2 = asked[0]!.messages.flatMap((m) => ("text" in m && typeof m.text === "string" ? [m.text] : [])).join("\n");
  expect(note2).not.toContain("moving");
});

test("nothing visual sent: the model is told it cannot see, on that request only", async () => {
  asked.length = 0;
  final = "speak";
  // One runner, two turns: the note rides the request, never the stored conversation.
  const runner = new LiveTurnRunner(look, {}, { approve: allowAll });
  await runner.runTurn("look at that", [], () => {}, new AbortController().signal);
  const first = asked[0]!.messages.map((m) => ("text" in m && typeof m.text === "string" ? m.text : "")).join("\n");
  expect(first).toContain("cannot see anything");
  asked.length = 0;
  await runner.runTurn("look at that", [], () => {}, new AbortController().signal);
  const second = asked[0]!.messages.map((m) => ("text" in m && typeof m.text === "string" ? m.text : "")).join("\n");
  expect(second.split("cannot see anything").length - 1).toBe(1); // this turn's note only, not accumulated
});

test("an idea about seeing is not a look: no frame, no describe, no deliberation", async () => {
  // "Heartbeat from the camera ... she could pace to how hard you actually are"
  expect(ideaTalk("Heartbeat from the camera (skin colour changes over seconds) → she could pace to how hard you actually are, not just what you say.")).toBe(true);
  expect(ideaTalk("what if you could see my heartbeat")).toBe(true);
  expect(ideaTalk("maybe someday the camera reads my pulse")).toBe(true);
  // Real requests are not framed as ideas and stay looks.
  expect(ideaTalk("could you read this?")).toBe(false);
  expect(ideaTalk("I would like to see the picture")).toBe(false);
  expect(ideaTalk("look at this")).toBe(false);
  const scr = { data: "c2NyZWVu", mime: "image/jpeg", source: "screen" as const };
  asked.length = 0;
  final = "speak";
  await new LiveTurnRunner(look, {}, { approve: allowAll }).runTurn("she could pace to my heartbeat from the camera someday", [scr], () => {}, new AbortController().signal);
  const req = asked[0]!;
  const images = req.messages.flatMap((m) => ("images" in m && Array.isArray(m.images) ? m.images : []));
  expect(images).toEqual([]); // the idea turn carries no view
  const note = req.messages.flatMap((m) => ("text" in m && typeof m.text === "string" ? [m.text] : [])).join("\n");
  expect(note).not.toContain("You're viewing the user's");
});

test("a source the turn asks about but that is not shared is named, so the model never pretends", async () => {
  const cam = { data: "Y2FtZXJh", mime: "image/jpeg", source: "camera" as const };
  const scr = { data: "c2NyZWVu", mime: "image/jpeg", source: "screen" as const };
  const noteOf = (r: ChatRequest) => r.messages.flatMap((m) => ("text" in m && typeof m.text === "string" ? [m.text] : [])).join("\n");
  asked.length = 0;
  final = "speak";
  // Both on, screen question: one picture, the screen's, labelled as such.
  await new LiveTurnRunner(look, {}, { approve: allowAll }).runTurn("what's on my screen?", [cam, scr], () => {}, new AbortController().signal);
  const note = noteOf(asked[0]!);
  expect(note).not.toContain("is not shared right now");
  expect(note).toContain("[One live picture attached: picture 1 is the shared screen");
  expect(note).not.toContain("Live camera and screen");
  const sentLabels = asked[0]!.messages.flatMap((m) => ("images" in m && Array.isArray(m.images) ? m.images.map((i) => i.label) : []));
  expect(sentLabels).toEqual([SCREEN_FRAME_LABEL]);
  // Both on, a question naming neither: both pictures, for awareness.
  asked.length = 0;
  await new LiveTurnRunner(look, {}, { approve: allowAll }).runTurn("hello there", [cam, scr], () => {}, new AbortController().signal);
  expect(noteOf(asked[0]!)).toContain("[2 live pictures attached: picture 1 is the live webcam");
  // Camera only: a screen question is told the screen isn't there.
  asked.length = 0;
  await new LiveTurnRunner(look, {}, { approve: allowAll }).runTurn("what's on my screen?", [cam], () => {}, new AbortController().signal);
  expect(noteOf(asked[0]!)).toContain("no screen is being shared this turn");
  // Screen only: a self question is told the camera isn't there.
  asked.length = 0;
  await new LiveTurnRunner(look, {}, { approve: allowAll }).runTurn("am I on camera?", [scr], () => {}, new AbortController().signal);
  expect(noteOf(asked[0]!)).toContain("the camera is off");
});

test("a scene reply the guard rejects whole is re-asked once, bare and plain — never spoken", async () => {
  const sceneLine = "I feel amazing right now. I'm stroking hard, taking a break, then stroking hard again";
  const rejected = [
    "I'm so glad!",
    "You sound like you're on a fantastic rollercoaster, George.",
    "Then tell me, you glorious thing!",
  ];
  for (const bad of rejected) {
    asked.length = 0;
    final = "speak";
    fillerOnce = bad;
    const events: SseEvent[] = [];
    const runner = new LiveTurnRunner(look, {}, { approve: allowAll });
    try {
      await runner.runTurn(sceneLine, [], (e) => { events.push(e); }, new AbortController().signal);
    } finally { fillerOnce = null; }
    // The rejected line never reached the user; the retry's plain line did.
    expect(events.filter((e) => e.type === "text_delta")).toEqual([{ type: "text_delta", text: "Here is what I found." }]);
    expect(asked).toHaveLength(2);
    expect(asked[1]!.tools).toHaveLength(0); // bare: no tools on the retry
    const retryText = asked[1]!.messages.map((m) => ("text" in m && typeof m.text === "string" ? m.text : "")).join("\n");
    expect(retryText).toContain("That reply was dropped");
    expect((runner as unknown as { messages: Message[] }).messages.at(-1)).toMatchObject({ role: "assistant", text: "Here is what I found." });
  }
  // The scene turn itself carried the rhythm note, in code.
  expect(asked[0]!.messages.map((m) => ("text" in m && typeof m.text === "string" ? m.text : "")).join("\n")).toContain("mirror the rhythm");
});

test("a stated name is pinned: later, 'what's her name?' answers one name in code", async () => {
  asked.length = 0;
  final = "speak";
  fillerOnce = null;
  const runner = new LiveTurnRunner(look, {}, { approve: allowAll });
  const ev1: SseEvent[] = [];
  await runner.runTurn("Her name is Gigi.", [], (e) => { ev1.push(e); }, new AbortController().signal);
  expect(ev1.filter((e) => e.type === "text_delta")).toEqual([{ type: "text_delta", text: "Saved Gigi to my notes." }]);
  expect(asked).toHaveLength(0); // the save turn never reached a model
  // Exchanges pass (the history cap would drop the naming turn)...
  for (const t of ["tell me more", "look at that curve", "what else"]) {
    final = "speak";
    await runner.runTurn(t, [], () => {}, new AbortController().signal);
  }
  const beforeAsk = asked.length;
  const ev2: SseEvent[] = [];
  await runner.runTurn("What's her name?", [], (e) => { ev2.push(e); }, new AbortController().signal);
  expect(ev2.filter((e) => e.type === "text_delta")).toEqual([{ type: "text_delta", text: "That's Gigi." }]);
  expect(asked).toHaveLength(beforeAsk); // answered in code: no model, no candidate list
  // ...and ordinary turns carry the pin so she is not forgotten mid-call.
  final = "speak";
  await runner.runTurn("describe her outfit", [{ data: "c2NyZWVu", mime: "image/jpeg", source: "screen" as const }], () => {}, new AbortController().signal);
  const texts = asked.at(-1)!.messages.map((m) => ("text" in m && typeof m.text === "string" ? m.text : "")).join("\n");
  expect(texts).toContain("person on the shared screen is Gigi");
  expect(texts).not.toContain("candidate");
});

test("a context-length refusal shrinks the request and asks again instead of erroring", async () => {
  asked.length = 0;
  final = "speak";
  ctxRejects = 1;
  const events: SseEvent[] = [];
  try {
    await new LiveTurnRunner(look, {}, { approve: allowAll }).runTurn("hello there", [], (e) => { events.push(e); }, new AbortController().signal);
  } finally { ctxRejects = 0; }
  expect(events.filter((e) => e.type === "error")).toEqual([]);
  expect(events.filter((e) => e.type === "text_delta")).toEqual([{ type: "text_delta", text: "Here is what I found." }]);
  // One refused attempt, then the usual seven steps at the shrunk level.
  expect(asked).toHaveLength(8);
  expect(asked[1]!.maxTokens).toBe(1024); // the shrunk retry carries the smaller allowance
});

test("context refusals past the floor budget surface as the error, after every shrink level", async () => {
  asked.length = 0;
  final = "speak";
  ctxRejects = 99;
  const events: SseEvent[] = [];
  try {
    await new LiveTurnRunner(look, {}, { approve: allowAll }).runTurn("hello there", [], (e) => { events.push(e); }, new AbortController().signal);
  } finally { ctxRejects = 0; }
  expect(events.filter((e) => e.type === "text_delta")).toEqual([]);
  expect(events.filter((e) => e.type === "error")).toHaveLength(1);
  expect(asked).toHaveLength(4); // full request + three shrunk levels, then it gives up
});

test("a question inside a feeling statement gets a second sentence, not the scene cap", () => {
  // The exact turn: love + a question, but no "?" at the end, so it classifies as a scene.
  const turn = "My heart is beating so hard in my chest and I'm stroking right now. I love you so much. Please tell me what am I looking at when I'm stroking. That is what's so important.";
  expect(asksAnything(turn)).toBe(true);
  expect(sceneSentences(turn)).toBe(2);
  expect(sceneSentences("I'm stroking hard, taking a break, then stroking again")).toBe(1);
  expect(sceneSentences("oh god I'm stroking")).toBe(1);
  // A plain question is not a scene, but the helper agrees it asks.
  expect(asksAnything("what is two plus two?")).toBe(true);
  expect(asksAnything("mmm")).toBe(false);
});

test("'describe what I'm doing' is answered from the view, said in code", async () => {
  asked.length = 0;
  final = "speak";
  const cam = { data: "Y2FtZXJh", mime: "image/jpeg", source: "camera" as const };
  await new LiveTurnRunner(look, {}, { approve: allowAll }).runTurn("please describe in detail what I'm doing right now", [cam], () => {}, new AbortController().signal);
  const note = asked[0]!.messages.map((m) => ("text" in m && typeof m.text === "string" ? m.text : "")).join("\n");
  expect(note).toContain("[He asked what he's doing, from the live view.]");
});

test("provenance tags ride the prompt: typed, pasted, overheard — never plain speech", async () => {
  asked.length = 0;
  final = "speak";
  const noop = () => {};
  const sig = new AbortController().signal;
  const userTexts = (mark: number) =>
    asked.slice(mark).flatMap((r) => r.messages).filter((m) => m.role === "user" && "text" in m && typeof m.text === "string");
  let mark = asked.length;
  await new LiveTurnRunner(look, {}, { approve: allowAll }).runTurn("typed marker alpha: what is two plus two", [], noop, sig, undefined, false, true);
  const typedTexts = userTexts(mark).map((m) => (m as { text: string }).text);
  expect(typedTexts.some((t) => t.includes("typed marker alpha"))).toBe(true);
  expect(typedTexts.some((t) => t.includes("Typed, not spoken"))).toBe(true);
  mark = asked.length;
  await new LiveTurnRunner(look, {}, { approve: allowAll }).runTurn("pasted marker beta: what is two plus two", [], noop, sig, undefined, false, false, true);
  const pastedTexts = userTexts(mark).map((m) => (m as { text: string }).text);
  expect(pastedTexts.some((t) => t.includes("Pasted material, not their own words"))).toBe(true);
  expect(pastedTexts.some((t) => t.includes("never save it with `remember` unless they explicitly ask"))).toBe(true);
  mark = asked.length;
  await new LiveTurnRunner(look, {}, { approve: allowAll }).runTurn("overheard marker gamma: what is two plus two", [], noop, sig, undefined, false, false, false, "other 1");
  const heardTexts = userTexts(mark).map((m) => (m as { text: string }).text);
  expect(heardTexts.some((t) => t.includes("Overheard audio"))).toBe(true);
  mark = asked.length;
  await new LiveTurnRunner(look, {}, { approve: allowAll }).runTurn("spoken marker delta: what is two plus two", [], noop, sig);
  const spokenTexts = userTexts(mark).map((m) => (m as { text: string }).text);
  expect(spokenTexts.some((t) => t.includes("spoken marker delta"))).toBe(true);
  for (const t of spokenTexts) {
    expect(t).not.toContain("Typed, not spoken");
    expect(t).not.toContain("Pasted material");
    expect(t).not.toContain("Overheard audio");
  }
  // A voice-matched owner turn tells the model the speaker is really them.
  mark = asked.length;
  await new LiveTurnRunner(look, {}, { approve: allowAll }).runTurn("voice matched epsilon: what is two plus two", [], noop, sig, undefined, false, false, false, "you");
  const ownerTexts = userTexts(mark).map((m) => (m as { text: string }).text);
  expect(ownerTexts.some((t) => t.includes("Voice check") && t.includes("enrolled owner"))).toBe(true);
  expect(ownerTexts.some((t) => t.includes("Overheard audio"))).toBe(false);
});
