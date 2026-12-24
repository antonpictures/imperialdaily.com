// The call-boot warm-up must prime the brain the call will really use: a call
// that did not pick the local default must never make Ollama load its weights.
import { expect, test, vi } from "vitest";
import { ToolSet } from "../capabilities/dispatch.ts";
import { allowAll } from "../capabilities/approval.ts";
import { LiveTurnRunner } from "./turn-runner.ts";

process.env.ALICE_BUS_SOCK = "/nonexistent/alice-bus-test.sock";

const warmed: { provider?: string; model?: string }[] = [];
vi.mock("@companion/harness", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@companion/harness")>()),
  streamProvider: (p: { id?: string }, _k: unknown, req: { model?: string }) => {
    warmed.push({ provider: p.id, model: req.model });
    return (async function* () { /* the warm-up discards its output */ })();
  },
}));

const lines = [
  { id: "alice", name: "Alice of SIFTA Free", operator: "alice", provider: "ollama", model: "AliceG4U:latest" },
  { id: "nvidia", name: "Jensen's Girlfriend Free", operator: "maria", provider: "nvidia", model: "nvidia/nemotron-3.5-lightning-30b-a3b" },
  { id: "kiro", name: "Carlton Free", operator: "kiro", provider: "", model: "" },
];
vi.mock("../providers.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../providers.js")>()),
  callLines: () => lines,
  defaultLineId: () => "alice",
  // The saved Settings default is the big local model nobody picked.
  resolveLive: () => ({ provider: { id: "ollama", keyless: true, protocol: "openai-chat", baseURL: "http://127.0.0.1:11434" }, model: "Qwen4-35B-A3B-64k:latest", apiKey: null }),
  resolveLiveFor: (providerId: string, model: string) => providerId === "nvidia"
    ? { provider: { id: "nvidia", keyless: false, protocol: "openai-chat", baseURL: "https://integrate.api.nvidia.com/v1" }, model, apiKey: "k" }
    : providerId === "ollama"
      ? { provider: { id: "ollama", keyless: true, protocol: "openai", baseURL: "http://127.0.0.1:11434/v1" }, model, apiKey: null }
      : null,
  hostedBrainFor: () => null,
}));
vi.mock("../prompt.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../prompt.ts")>()),
  assistantName: () => "Alice",
}));

const runner = () => new LiveTurnRunner(new ToolSet([]), {}, { approve: allowAll });

test("a local call line warms its own model, never the un-picked default", async () => {
  warmed.length = 0;
  const r = runner();
  r.setLine("alice"); // the local Ollama line
  await r.warm(new AbortController().signal);
  // AliceG4U is what the call will load anyway; Qwen4 (the Settings default)
  // must not be pulled in by a call that never picked it.
  expect(warmed).toEqual([{ provider: "ollama", model: "AliceG4U:latest" }]);
});

test("a remote call line warms its own brain, not the default", async () => {
  warmed.length = 0;
  const r = runner();
  r.setLine("nvidia");
  await r.warm(new AbortController().signal);
  expect(warmed).toEqual([{ provider: "nvidia", model: "nvidia/nemotron-3.5-lightning-30b-a3b" }]);
});

test("a CLI-agent line warms nothing: its bound coding agent answers instead of the un-picked default", async () => {
  warmed.length = 0;
  const r = runner();
  r.setLine("kiro");
  await r.warm(new AbortController().signal);
  expect(warmed).toEqual([]);
});

test("a bound coding agent warms itself: the warm-up stands down", async () => {
  warmed.length = 0;
  const r = runner();
  r.setBoundAgentId("opencode");
  await r.warm(new AbortController().signal);
  expect(warmed).toEqual([]);
});
