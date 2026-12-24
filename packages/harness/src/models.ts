import type { ModelInfo, ProviderInfo } from "./types"
import { catalogModels, getModels } from "./catalog"
import { isReasoningModel } from "./effort"

const NON_CHAT =
  /(embedding|embed|whisper|tts|text-to-speech|\baudio\b|speech|dall-?e|\bimage\b|moderation|rerank|guard|stable-diffusion|\bsora\b|realtime|transcribe|\bclip\b|reranker)/i

// Vendors sometimes list non-chat models in /v1/models. Inception serves these
// on /v1/decisions and /v1/edit|fim/completions — never on chat/completions —
// so they must not appear in a picker whose only wire is chat/completions.
const NON_CHAT_MODELS: Record<string, readonly string[]> = {
  inception: ["mercury-decide", "mercury-edit-2"],
}

const TIMEOUT = 8000

interface LiveModel {
  id: string
  name?: string
  raw: any
  capabilities?: OllamaModelCapabilities
}

/** What Ollama's /api/show reports for one local model: whether it really
 *  thinks or sees, and the context window it loads with. Local model names
 *  are owner-chosen ("nemotron-3.5-bolt-16k:latest"), so a name heuristic
 *  cannot tell — the server's own capability list can. */
export interface OllamaModelCapabilities {
  thinking?: boolean
  vision?: boolean
  contextWindow?: number
  parameters?: string
}

const OLLAMA_SHOW_TTL = 60_000
const OLLAMA_SHOW_TIMEOUT = 1500
const ollamaShowCache = new Map<string, { at: number; value: Promise<OllamaModelCapabilities | null> }>()
const ollamaRoot = (baseURL: string) => baseURL.replace(/\/v1\/?$/, "")

/** Parse one /api/show payload. `capabilities` is the truth when present
 *  (absence of "thinking" means it does not think); `parameters` carries the
 *  num_ctx Ollama actually loads, which wins over the architecture maximum. */
export function parseOllamaShow(d: any): OllamaModelCapabilities {
  const caps: string[] = Array.isArray(d?.capabilities) ? d.capabilities.filter((x: unknown) => typeof x === "string") : []
  const template = typeof d?.template === "string" ? d.template : ""
  // Some reasoning models (Muse Glimmer) do not advertise Ollama's "thinking"
  // capability yet still carry a reasoning_effort / "to=self" template and emit
  // reasoning tokens. Treat their template as evidence of a thinking channel.
  const templateThinking = /reasoning_effort|Reasoning strength:|<\|start\|>assistant to=self/i.test(template)
  const thinking = caps.length ? caps.includes("thinking") || templateThinking : d?.thinking && typeof d.thinking === "object" ? true : templateThinking || undefined
  const vision = caps.length ? caps.includes("vision") : undefined
  const parameters = typeof d?.parameters === "string" ? d.parameters : undefined
  const numCtx = parameters ? /(?:^|\n)\s*num_ctx\s+(\d+)/.exec(parameters)?.[1] : undefined
  let contextWindow = numCtx ? Number(numCtx) : undefined
  if (!contextWindow && d?.model_info && typeof d.model_info === "object") {
    for (const [k, v] of Object.entries(d.model_info as Record<string, unknown>)) {
      if (k.endsWith(".context_length") && typeof v === "number" && v > 0) { contextWindow = v; break }
    }
  }
  return {
    ...(thinking !== undefined ? { thinking } : {}),
    ...(vision !== undefined ? { vision } : {}),
    ...(contextWindow ? { contextWindow } : {}),
    ...(parameters ? { parameters } : {}),
  }
}

/** The model's real capabilities from the local Ollama server, cached briefly
 *  so a model list or a turn never pays /api/show twice. Null when the server
 *  cannot be asked (old Ollama, offline); callers fall back to the name guess. */
export function ollamaModelCapabilities(baseURL: string, model: string, timeoutMs = OLLAMA_SHOW_TIMEOUT): Promise<OllamaModelCapabilities | null> {
  const root = ollamaRoot(baseURL)
  const key = `${root}|${model}`
  const now = Date.now()
  const hit = ollamaShowCache.get(key)
  if (hit && now - hit.at < OLLAMA_SHOW_TTL) return hit.value
  const value = (async () => {
    try {
      const res = await fetch(`${root}/api/show`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model }),
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!res.ok) return null
      return parseOllamaShow(await res.json())
    } catch {
      return null
    }
  })()
  ollamaShowCache.set(key, { at: now, value })
  return value
}

async function fetchOpenAICompat(baseURL: string, apiKey?: string): Promise<LiveModel[]> {
  const res = await fetch(`${baseURL.replace(/\/$/, "")}/models`, {
    headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {},
    signal: AbortSignal.timeout(TIMEOUT),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const json: any = await res.json()
  const data: any[] = json.data ?? json.models ?? []
  return data.map((m) => ({ id: m.id ?? m.name, name: m.name, raw: m })).filter((m) => m.id)
}

async function fetchAnthropic(baseURL: string, apiKey?: string): Promise<LiveModel[]> {
  const res = await fetch(`${baseURL.replace(/\/$/, "")}/models?limit=1000`, {
    headers: { "x-api-key": apiKey ?? "", "anthropic-version": "2023-06-01" },
    signal: AbortSignal.timeout(TIMEOUT),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const json: any = await res.json()
  return (json.data ?? []).map((m: any) => ({ id: m.id, name: m.display_name, raw: m }))
}

function costFrom(meta: any, raw: any): { input: number; output: number } | undefined {
  if (meta?.cost && (meta.cost.input != null || meta.cost.output != null)) {
    return { input: meta.cost.input ?? 0, output: meta.cost.output ?? 0 }
  }
  // OpenRouter exposes per-token pricing as strings
  if (raw?.pricing && (raw.pricing.prompt != null || raw.pricing.completion != null)) {
    const input = parseFloat(raw.pricing.prompt) * 1e6
    const output = parseFloat(raw.pricing.completion) * 1e6
    if (!Number.isNaN(input) || !Number.isNaN(output)) return { input: input || 0, output: output || 0 }
  }
  return undefined
}

function isChat(id: string, meta: any, providerId?: string): boolean {
  if (NON_CHAT.test(id)) return false
  if (providerId && NON_CHAT_MODELS[providerId]?.includes(id)) return false
  const out = meta?.modalities?.output
  if (Array.isArray(out) && out.length && !out.includes("text")) return false
  return true
}

function enrich(l: LiveModel, meta: any, providerId: string): ModelInfo {
  const caps = l.capabilities
  return {
    id: l.id,
    name: meta?.name ?? l.name ?? l.id,
    providerId,
    contextWindow: meta?.limit?.context ?? caps?.contextWindow ?? l.raw?.context_length ?? l.raw?.inputTokenLimit,
    maxOutput: meta?.limit?.output ?? l.raw?.outputTokenLimit,
    reasoning: caps?.thinking ?? meta?.reasoning ?? isReasoningModel(l.id),
    // Real image-input capability: models.dev modalities, Ollama's own
    // capabilities, else the provider's own payload (OpenRouter ships
    // `architecture.input_modalities`). undefined = unknown.
    vision:
      caps?.vision ??
      meta?.modalities?.input?.includes("image") ??
      (l.raw?.architecture?.input_modalities?.includes?.("image") || undefined),
    cost: costFrom(meta, l.raw),
    live: true,
  }
}

/**
 * Live model list for a provider, enriched with models.dev metadata. Falls back to the models.dev
 * catalog, then the offline snapshot, if the live endpoint is unavailable. `onLiveError` hears why
 * the live endpoint failed, so a caller can tell a rejected key from an unreachable host.
 */
export async function fetchModels(provider: ProviderInfo, apiKey?: string, onLiveError?: (e: unknown) => void): Promise<ModelInfo[]> {
  const catalogId = (provider as any).catalogId as string | undefined
  let live: LiveModel[] = []
  try {
    if (provider.protocol === "anthropic") live = await fetchAnthropic(provider.baseURL, apiKey)
    else live = await fetchOpenAICompat(provider.baseURL, apiKey)
  } catch (e) {
    onLiveError?.(e) // then fall through to catalog/snapshot
  }

  if (!live.length) return (await getModels(provider.id, catalogId)).filter((m) => isChat(m.id, undefined, provider.id))

  // Local Ollama knows each model's real capabilities; ask it (bounded, cached)
  // so the picker offers effort choices for thinking models whose names do not
  // look like reasoning models ("nemotron-3.5-bolt-16k:latest").
  if (provider.id === "ollama") {
    let next = 0
    const worker = async () => {
      while (next < live.length) {
        const l = live[next++]!
        const caps = await ollamaModelCapabilities(provider.baseURL, l.id)
        if (caps) l.capabilities = caps
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, live.length) }, worker))
  }

  const meta = await catalogModels(catalogId)
  return live
    .map((l) => enrich(l, meta[l.id], provider.id))
    .filter((m) => isChat(m.id, meta[m.id], provider.id))
    .sort((a, b) => a.name.localeCompare(b.name))
}
