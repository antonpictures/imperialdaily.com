import { afterEach, describe, expect, it, vi } from "vitest"
import { fetchModels } from "./models"
import type { ProviderInfo } from "./types"

afterEach(() => vi.unstubAllGlobals())

const inception: ProviderInfo = {
  id: "inception",
  name: "Inception",
  protocol: "openai-chat",
  baseURL: "https://api.inceptionlabs.ai/v1",
  // No catalogId: the live endpoint is the only source, so this test never
  // touches models.dev or the on-disk catalog cache.
}

describe("fetchModels", () => {
  it("never offers Inception's decisions/edit models in a chat picker", async () => {
    // Inception's /v1/models really does list Mercury Decide; it only answers
    // on /v1/decisions, so selecting it in Settings would always fail.
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      data: [{ id: "mercury-decide" }, { id: "mercury-edit-2" }, { id: "mercury-3" }],
    }), { status: 200 })))

    const models = await fetchModels(inception, "test-key")
    expect(models.map((m) => m.id)).toEqual(["mercury-3"])
  })

  it("keeps other providers' model ids alone", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      data: [{ id: "mercury-decide" }, { id: "other-model" }],
    }), { status: 200 })))

    const models = await fetchModels({ ...inception, id: "other" }, "test-key")
    expect(models.map((m) => m.id)).toEqual(["mercury-decide", "other-model"])
  })

  it("reads Ollama's own capabilities for reasoning, vision and the loaded context", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: unknown, init?: { body?: string }) => {
      const u = String(url)
      if (u.endsWith("/models")) {
        return new Response(JSON.stringify({ data: [{ id: "nemotron-3.5-bolt-16k:latest" }, { id: "llama3.2:latest" }] }), { status: 200 })
      }
      if (u.endsWith("/api/show")) {
        const model = JSON.parse(String(init?.body ?? "{}")).model
        return new Response(JSON.stringify(model.startsWith("nemotron")
          ? {
              capabilities: ["completion", "vision", "audio", "tools", "thinking"],
              parameters: "num_ctx 16384\ntemperature 1",
              model_info: { "gemma4.context_length": 65536 },
            }
          : { capabilities: ["completion", "tools"], parameters: "num_ctx 4096" }), { status: 200 })
      }
      return new Response("not found", { status: 404 })
    }))
    const ollama: ProviderInfo = { id: "ollama", name: "Ollama (local)", protocol: "openai", baseURL: "http://ollama-cap.test:11434/v1", keyless: true }
    const models = await fetchModels(ollama)
    expect(models.find((m) => m.id.startsWith("nemotron"))).toMatchObject({ reasoning: true, vision: true, contextWindow: 16384 })
    expect(models.find((m) => m.id.startsWith("llama"))).toMatchObject({ reasoning: false, vision: false, contextWindow: 4096 })
  })
})
