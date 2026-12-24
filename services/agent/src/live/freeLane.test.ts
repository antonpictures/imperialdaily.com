import { expect, test } from "vitest";
import { paidModelRefusal } from "./freeLane.ts";

const live = (id: string, model: string) =>
  ({ provider: { id, name: id, protocol: "openai-chat", baseURL: "https://x/v1" }, model, apiKey: "k" }) as never;

test("a paid OpenCode model is refused by name, before any request", () => {
  const said = paidModelRefusal(live("opencode-go", "kimi-k3"));
  expect(said).toContain("free models only");
  expect(said).toContain("kimi-k3");
  // It names the free ones, and the way out that costs nothing.
  expect(said).toContain("iceman-contributor-free");
  expect(said).toContain("Alice of SIFTA");
  expect(paidModelRefusal(live("opencode-zen", "deepseek-v4.1-flash"))).toContain("paid one");
  expect(paidModelRefusal(live("opencode-zen", "deepseek-v4.1-flash"))).toContain("iceman-free");
});

test("the free rows pass, and every other provider is untouched", () => {
  expect(paidModelRefusal(live("opencode-go", "iceman-contributor-free"))).toBe("");
  expect(paidModelRefusal(live("opencode-go", "iceman-contributor-free"))).toBe("");
  expect(paidModelRefusal(live("opencode-go", "subq-savant-1.5"))).toContain("free models only");
  expect(paidModelRefusal(live("opencode-go", "deepseek-v4.1-flash"))).toBe("");
  expect(paidModelRefusal(live("opencode-zen", "deepseek-v4.1-flash-free"))).toBe("");
  expect(paidModelRefusal(live("anthropic", "claude-opus-5-5"))).toBe("");
  expect(paidModelRefusal(live("ollama", "qwen3.5:0.8b"))).toBe("");
  expect(paidModelRefusal(null)).toBe("");
});

test("OpenRouter's free rows are allowed by suffix; a paid twin is refused", () => {
  expect(paidModelRefusal(live("openrouter", "nvidia/nemotron-3.5-super-vl:free"))).toBe("");
  expect(paidModelRefusal(live("openrouter", "upstage/solar-mini-4-5:free"))).toBe("");
  const paid = paidModelRefusal(live("openrouter", "nvidia/nemotron-3.5-super-vl"));
  expect(paid).toContain("free models only");
  expect(paid).toContain(":free");
});
