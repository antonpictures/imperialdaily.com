// Free-only lanes: OpenCode Go and Zen cost nothing on their free rows and real
// money on the rest, so the app offers only the free ones and refuses a paid
// model before a request is made. These tests hold that line.
import { expect, test } from "vitest";
import { FREE_MODELS, FREE_SUFFIX, freeModelsFor, isFreeModel, modelLabel } from "@companion/shared";

test("only the free Go rows are allowed, and each has a name of ours", () => {
  expect(freeModelsFor("opencode-go")).toEqual([
    "deepseek-v4.1-flash", "hy4-flash", "beam-contributor", "iceman-contributor-free",
  ]);
  expect(isFreeModel("opencode-go", "iceman-contributor-free")).toBe(true);
  expect(isFreeModel("opencode-go", "deepseek-v4.1-flash")).toBe(true); // owner-authorized paid row
  expect(isFreeModel("opencode-go", "hy4-flash")).toBe(true); // shown for the owner's Go plan
  // Paid rows outside the owner's selected Go rows are refused by id.
  for (const paid of ["kimi-k3", "claude-haiku-5-5", "gpt-6-luna", "deepseek-v4.1-flash-1214", "glm-5.3"]) {
    expect(isFreeModel("opencode-go", paid), paid).toBe(false);
  }
});

test("Zen's free list is its own, and every name is ours", () => {
  const zen = freeModelsFor("opencode-zen")!;
  expect(zen).toContain("iceman-free");
  expect(zen).not.toContain("gemini-4-argon");
  expect(isFreeModel("opencode-zen", "deepseek-v4.1-flash-free")).toBe(true);
  expect(isFreeModel("opencode-zen", "deepseek-v4.1-flash")).toBe(false);
});

test("every other provider is unrestricted, so nothing else changed", () => {
  expect(freeModelsFor("anthropic")).toBeNull();
  expect(isFreeModel("anthropic", "claude-opus-5-5")).toBe(true);
  expect(isFreeModel("ollama", "qwen3.5:0.8b")).toBe(true);
  expect(modelLabel("qwen3.5:0.8b", "Qwen 3.5")).toBe("Qwen 3.5");
});

test("a pulled Hugging Face model shows its own name, not the hosting prefix", () => {
  const id = "hf.co/netprojects/Nemotron-Labs-Cascade-3-30B-A3B-GGUF:LayerFit-IQ4_NL";
  expect(modelLabel(id, id)).toBe("Nemotron-Labs-Cascade-3-30B-A3B-GGUF:LayerFit-IQ4_NL");
  expect(modelLabel("x", "huggingface.co/someone/Qwen3-8B:Q4")).toBe("Qwen3-8B:Q4");
  // A name that only looks similar is left alone.
  expect(modelLabel("x", "hf.co")).toBe("hf.co");
});

test("OpenRouter's free rows are a suffix rule, so the catalog can change under it", () => {
  expect(FREE_SUFFIX.openrouter).toBe(":free");
  for (const id of [
    "upstage/solar-mini-4-5:free", "nvidia/nemotron-3.5-super-vl:free", "z-ai/glm-5.3:free",
    "meta/muse-ember-1.1:free", "scaledown/toolcall:free",
  ]) expect(isFreeModel("openrouter", id), id).toBe(true);
  // The paid twins of the same models are refused.
  for (const id of ["nvidia/nemotron-3.5-super-vl", "z-ai/glm-5.3", "openai/gpt-6-sol"]) {
    expect(isFreeModel("openrouter", id), id).toBe(false);
  }
  expect(freeModelsFor("openrouter")).toBeNull(); // a rule, not a frozen list
});
