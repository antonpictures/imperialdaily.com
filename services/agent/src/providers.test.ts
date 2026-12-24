import { describe, expect, it, beforeAll } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.OPENLIVE_HOME = mkdtempSync(join(tmpdir(), "openlive-prov-"));

const { setSetting } = await import("@companion/db");
const { characterVoiceFor, clonedVoicesEnabled, liveReady, liveReasoning, providerInfo, resolveLive, resolveLiveFor } = await import("./providers");

// Cloned voices are opt-in: off means every card keeps its stock voice, even
// with a clone assigned to it (Settings → Audio's checkbox).
describe("cloned voices", () => {
  it("are on for a desktop with no choice saved, and a saved off wins", async () => {
    expect(clonedVoicesEnabled()).toBe(true);
    await setSetting("clonedVoices", "0");
    expect(clonedVoicesEnabled()).toBe(false);
    await setSetting("characterVoices", JSON.stringify({ kiro: "8705a7b7-4032-4067-bdd6-e270bdf18183" }));
    expect(characterVoiceFor("kiro")).toBeUndefined();
    await setSetting("clonedVoices", "1");
    expect(characterVoiceFor("kiro")).toBe("8705a7b7-4032-4067-bdd6-e270bdf18183");
    await setSetting("clonedVoices", "");
    await setSetting("characterVoices", "");
  });
});

// A local provider is keyless — picking it must not fall through to a keyed
// default the user never chose (issue #13: Ollama → "No API key for Anthropic").
describe("resolveLive", () => {
  beforeAll(async () => { await setSetting("liveProviderId", "ollama"); await setSetting("liveModel", "qwen3:8b"); });

  it("honours a keyless provider with no API keys configured", () => {
    const { provider, model, apiKey } = resolveLive();
    expect(provider.id).toBe("ollama");
    expect(provider.keyless).toBe(true);
    expect(model).toBe("qwen3:8b");
    expect(apiKey).toBeNull();
  });

  it("reaches Ollama at the configured address", async () => {
    await setSetting("ollamaBaseUrl", "http://nas.local:11434");
    expect(resolveLive().provider.baseURL).toBe("http://nas.local:11434/v1");
    await setSetting("ollamaBaseUrl", "");
    expect(resolveLive().provider.baseURL).toBe("http://localhost:11434/v1");
  });

  it("resolves a character's own brain by provider + model, key and all", () => {
    const saved = process.env.OPENCODE_GO_API_KEY;
    process.env.OPENCODE_GO_API_KEY = "test-go-key";
    try {
      const live = resolveLiveFor("opencode-go", "iceman-contributor-free");
      expect(live?.provider.id).toBe("opencode-go");
      expect(live?.provider.baseURL).toBe("https://opencode.ai/inference/go/openai/v1");
      expect(live?.model).toBe("iceman-contributor-free");
      expect(live?.apiKey).toBe("test-go-key");
      expect(liveReady(live)).toBe(true);
      delete process.env.OPENCODE_GO_API_KEY;
      expect(liveReady(resolveLiveFor("opencode-go", "iceman-contributor-free"))).toBe(false);
    } finally {
      if (saved === undefined) delete process.env.OPENCODE_GO_API_KEY; else process.env.OPENCODE_API_KEY = saved;
    }
    // Unknown provider or no model named: no brain, never a guess.
    expect(resolveLiveFor("no-such-provider", "m")).toBeNull();
    expect(resolveLiveFor("opencode-go", "  ")).toBeNull();
  });

  it("keeps the chosen provider when it has no key, rather than answering from another", async () => {
    const saved = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = "test-not-a-real-key";
    await setSetting("liveProviderId", "openai");
    try {
      const { provider, apiKey } = resolveLive();
      expect(provider.id).toBe("openai");
      expect(apiKey).toBeNull();
    } finally {
      if (saved === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = saved;
      await setSetting("liveProviderId", "ollama");
    }
  });
});

describe("liveReasoning", () => {
  const live = (id: string, model: string, effort?: "low" | "high") => ({ provider: providerInfo(id)!, model, apiKey: null, effort });

  it("sends no reasoning setting to a model without a reasoning channel", () => {
    expect(liveReasoning(live("ollama", "llama3.2", "high"))).toEqual({});
    expect(liveReasoning(live("openai", "gpt-4o", "high"))).toEqual({});
  });

  it("leaves Ollama thinking at the model's own default on auto, whatever the family", () => {
    expect(liveReasoning(live("ollama", "frob/ternary-bonsai-2.5:27b"))).toEqual({});
    expect(liveReasoning(live("ollama", "qwen3.5:0.8b"))).toEqual({});
    expect(liveReasoning(live("ollama", "AliceG4U:latest"))).toEqual({});
    expect(liveReasoning(live("ollama", "llama3.2"))).toEqual({}); // no thinking channel: nothing to send
    expect(liveReasoning(live("ollama", "frob/ternary-bonsai-2.5:27b", "high"))).toEqual({ reasoningEffort: "high" });
  });

  it("leaves Qwen4 reasoning to the picker: auto thinks, a chosen effort lands, only None forces none", () => {
    const qwen4 = "Qwen4-35B-A3B-GGUF:UD-IQ3_XXS";
    // Auto: nothing sent, the model's own thinking stands.
    expect(liveReasoning(live("ollama", qwen4))).toEqual({});
    // A chosen effort (incl. the "low" a lean turn passes) lands as-is.
    expect(liveReasoning(live("ollama", qwen4, "low"))).toEqual({ reasoningEffort: "low" });
    expect(liveReasoning(live("ollama", qwen4, "high"))).toEqual({ reasoningEffort: "high" });
    // Picker = None: off, whatever else was passed.
    expect(liveReasoning({ ...live("ollama", qwen4), reasoningOff: true })).toEqual({ reasoningEffort: "none" });
    expect(liveReasoning({ ...live("ollama", qwen4, "low"), reasoningOff: true })).toEqual({ reasoningEffort: "none" });
    expect(liveReasoning({ ...live("ollama-cloud", qwen4), reasoningOff: true })).toEqual({ reasoningEffort: "none" });
    // No thinking channel: nothing to send, None included.
    expect(liveReasoning({ ...live("ollama", "llama3.2"), reasoningOff: true })).toEqual({});
  });

  it("uses Ollama's reported thinking capability when the model name says nothing", () => {
    const unknownName = "my-custom-model:latest";
    // Name heuristic would call this non-reasoning; the server says it thinks.
    expect(liveReasoning(live("ollama", unknownName, "high"), { thinking: true })).toEqual({ reasoningEffort: "high" });
    expect(liveReasoning({ ...live("ollama", unknownName), reasoningOff: true }, { thinking: true })).toEqual({ reasoningEffort: "none" });
    expect(liveReasoning(live("ollama", unknownName), { thinking: true })).toEqual({});
    // And a reasoning-looking name whose server reports no thinking channel gets nothing.
    expect(liveReasoning(live("ollama", "qwen3.5:0.8b", "high"), { thinking: false })).toEqual({});
    expect(liveReasoning({ ...live("ollama", "qwen3.5:0.8b"), reasoningOff: true }, { thinking: false })).toEqual({});
  })

  it("keeps auto minimal for OpenAI and thinking-free for Anthropic", () => {
    expect(liveReasoning(live("openai", "gpt-5"))).toEqual({ reasoningEffort: "minimal" });
    expect(liveReasoning(live("anthropic", "claude-sonnet-4-6"))).toEqual({});
  });

  it("passes a chosen effort through", () => {
    expect(liveReasoning(live("openai", "gpt-5", "high"))).toEqual({ reasoningEffort: "high" });
    expect(liveReasoning(live("anthropic", "claude-sonnet-4-6", "low"))).toEqual({ effort: "low" });
  });

  it("uses Inception's instant effort on auto and honours a chosen level", () => {
    expect(liveReasoning(live("inception", "mercury-3"))).toEqual({ reasoningEffort: "instant" });
    expect(liveReasoning(live("inception", "mercury-3", "high"))).toEqual({ reasoningEffort: "high" });
    // "none" is not in Inception's enum; an inherited off falls back to auto.
    expect(liveReasoning({ ...live("inception", "mercury-3"), reasoningOff: true })).toEqual({ reasoningEffort: "instant" });
  });
});
