import { brainErrorReason } from "@companion/shared"
import type { ChatRequest, ProviderEvent, ProviderInfo } from "./types"
import { streamAnthropic } from "./anthropic"
import { streamOpenAIResponses } from "./openai-responses"
import { streamOpenAIChat } from "./openai-chat"

export * from "./types"
export * from "./effort"
export * from "./catalog"
export * from "./models"
export * from "./registry"

/** Models that refused a request carrying tools and answered the same one without, and when to try tools on them again.
 *  Timed, never permanent: a single 400 (a cold proxy, a hiccup upstream) must not blind a model for the life of the process.
 *  While it holds, the request goes out without tools at once instead of paying the refusal every turn. */
const noTools = new Map<string, number>()
const NO_TOOLS_MS = 10 * 60_000

/** A 400 that tools may have caused. A context overflow or a missing model would pass or fail without tools for other reasons. */
const refusedAsBadRequest = (e: unknown) =>
  e instanceof Error && /^HTTP 400\b/.test(e.message) && !["context_length", "model_not_found"].includes(brainErrorReason(e))

/** Dispatch a streaming chat request to the right wire adapter: Anthropic
 *  (/messages), OpenAI Responses (/responses), or OpenAI Chat (/chat/completions). */
export function streamProvider(
  provider: ProviderInfo,
  apiKey: string | undefined,
  req: ChatRequest,
  signal: AbortSignal,
): AsyncGenerator<ProviderEvent> {
  if (provider.protocol === "anthropic")
    return streamAnthropic({ baseURL: provider.baseURL, apiKey, req, signal, quirks: provider.quirks })
  return streamOpenAICompatible(provider, apiKey, req, signal)
}

/** A server that cannot take tools (an Ollama model without them answers 400) still answers the turn: the
 *  request is retried once without them, before anything has streamed, and the model is skipped for tools
 *  for a while (see noTools) so the refusal is not paid every turn. */
async function* streamOpenAICompatible(
  provider: ProviderInfo,
  apiKey: string | undefined,
  req: ChatRequest,
  signal: AbortSignal,
): AsyncGenerator<ProviderEvent> {
  // Ollama unloads an idle model, so the next turn pays a full load (~10s+).
  // A 30-minute keep-alive holds the site's brain warm between calls; other
  // providers must never see the field (some reject unknown body params).
  const keepAlive = provider.id === "ollama" || provider.id === "ollama-cloud" ? "30m" : undefined
  const headers: Record<string, string> = {
    ...(provider.quirks?.userAgent ? { "user-agent": provider.quirks.userAgent } : {}),
    ...(provider.quirks?.sessionHeader && req.sessionId ? { "x-opencode-session": req.sessionId } : {}),
  }
  const stream = (r: ChatRequest) =>
    provider.protocol === "openai-chat"
      ? streamOpenAIChat({ baseURL: provider.baseURL, apiKey, req: r, signal, ...(keepAlive ? { keepAlive } : {}), ...(provider.quirks?.maxCompletionTokens ? { maxCompletionTokens: true } : {}), ...(Object.keys(headers).length ? { headers } : {}) })
      : streamOpenAIResponses({ baseURL: provider.baseURL, apiKey, req: r, signal, ...(keepAlive ? { keepAlive } : {}) })
  const key = `${provider.baseURL}|${req.model}`
  const bare: ChatRequest = { ...req, tools: [], toolChoice: undefined }
  const skipUntil = noTools.get(key) ?? 0
  if (skipUntil && skipUntil <= Date.now()) noTools.delete(key)
  if (!req.tools.length || noTools.has(key)) return yield* stream(bare)
  let started = false
  try {
    for await (const ev of stream(req)) {
      started = true
      yield ev
    }
  } catch (e) {
    if (started || !refusedAsBadRequest(e)) throw e
    // Say it, never swallow it: a 400 that tools caused used to vanish into the
    // fallback, so a model that lost tools for the rest of the process looked
    // like a character that simply could not look anything up.
    const why = (e as Error).message.replace(/\s+/g, " ").slice(0, 160)
    console.warn(`[harness] ${provider.id}/${req.model} refused a request with ${req.tools.length} tool(s) (${why}); answering without tools, tools skipped there for ${NO_TOOLS_MS / 60_000} min`)
    yield* stream(bare)
    noTools.set(key, Date.now() + NO_TOOLS_MS)
  }
}

