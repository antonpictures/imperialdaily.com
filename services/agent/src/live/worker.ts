import { streamProvider, isReasoningModel, type Message } from "@companion/harness";
import { WORKER_TOOLS } from "../capabilities/web.js";
import { allowAll } from "../capabilities/approval.js";
import { asMessage, dispatchAll, toolSpecs, ToolSet } from "../capabilities/dispatch.js";
import type { Emit, Session } from "../capabilities/types.js";
import { collectTurn, safeParseArgs } from "../turn.js";
import { HOSTED_WORKER_PROMPT, WORKER_PROMPT } from "../prompt.js";
import { isHostedProfile } from "../capabilities/groups.js";
import { resolveLive, type ResolvedLive } from "../providers.js";

// Only narrate once a step is ACTUALLY slow — under this it lands with the answer
// and a spoken bridge would just be chatter.
const NARRATE_AFTER_MS = 1500;
const MAX_NARRATIONS = 2;

// A short, natural spoken line built from what the worker is genuinely doing right
// now — the real query / page, not filler — so the voice fills a long tool wait
// with something true. Returns null when there's nothing worth saying.
function narrationFor(toolCalls: { name: string; arguments: string }[], count: number): string | null {
  const search = toolCalls.find((t) => t.name === "web_search");
  const fetch = toolCalls.find((t) => t.name === "fetch_url");
  const browse = toolCalls.find((t) => t.name === "browse_page");
  if (browse) {
    let host = "";
    try { host = new URL(String(safeParseArgs(browse.arguments)?.url ?? "")).hostname.replace(/^www\./, ""); } catch { /* skip */ }
    return host ? `Opening ${host} in the browser now.` : null;
  }
  if (search) {
    const q = String(safeParseArgs(search.arguments)?.query ?? "").split(/\s+/).slice(0, 7).join(" ").trim();
    if (!q) return null;
    return count === 0 ? `Still searching for ${q}.` : `Give me one more sec on ${q}.`;
  }
  if (fetch) {
    let host = "";
    try { host = new URL(String(safeParseArgs(fetch.arguments)?.url ?? "")).hostname.replace(/^www\./, ""); } catch { /* skip */ }
    return host ? `Reading through ${host} now.` : null;
  }
  return null;
}

// The worker keeps its multi-step tool grind out of the main conversation, so the
// main agent's context stays small and its non-tool turns stay sub-1s. Bounded
// tight: every extra round here is time the user waits.
const WORKER_MAX_STEPS = 5;

/** Run a delegated task on a fresh subagent that owns the web tools. Its TOOL
 *  activity streams to `emit` (so the UI shows it working); its text is NEVER
 *  spoken — only the final findings string is returned for the main agent to say.
 *  `brain` is the model answering this turn: the worker runs the lookup on it
 *  (same line, same key) instead of the configured default, which on the hosted
 *  site is the owner's local model, not the one the visitor is talking to. */
export async function runWorker(task: string, emit: Emit, signal: AbortSignal, brain?: ResolvedLive | null): Promise<string> {
  const { provider, model, apiKey } = brain ?? resolveLive();
  if (!model || (!apiKey && !provider.keyless)) return "(no model configured for the lookup)";

  const tools = new ToolSet(WORKER_TOOLS.filter((t) => !t.available || t.available({} as Session)));
  const toolDefs = toolSpecs(tools.list);
  const messages: Message[] = [
    { role: "system", text: isHostedProfile() ? HOSTED_WORKER_PROMPT : WORKER_PROMPT },
    { role: "user", text: task },
  ];
  // Worker reasons as little as possible — we want its tool results, fast.
  const reasoning = isReasoningModel(model) && provider.protocol === "openai" ? { reasoningEffort: "minimal" as const } : {};
  let narrations = 0;

  for (let step = 0; step < WORKER_MAX_STEPS; step++) {
    if (signal.aborted) return "(cancelled)";
    const turn = await collectTurn(
      streamProvider(provider, apiKey ?? undefined, { model, messages, tools: toolDefs, ...reasoning, maxTokens: 1024 }, signal),
      () => {}, // worker's own text is not spoken; discard its deltas
    );
    messages.push({ role: "assistant", text: turn.text, toolCalls: turn.toolCalls.length ? turn.toolCalls : undefined });
    if (!turn.toolCalls.length) return turn.text.trim() || "(no findings)";

    // If this step's tools take a while, speak ONE true line about what's happening
    // (the real query/page) so the main voice isn't dead-silent while we work. It is
    // `say`, not reply text: the commentary gate holds reply text after a tool until
    // the answer, so a text line arrived glued to the answer and was saved with it.
    let narrateTimer: ReturnType<typeof setTimeout> | undefined;
    if (narrations < MAX_NARRATIONS) {
      const line = narrationFor(turn.toolCalls, narrations);
      if (line) narrateTimer = setTimeout(() => { if (!signal.aborted) { narrations++; void emit({ type: "say", text: line }); } }, NARRATE_AFTER_MS);
    }
    const calls = turn.toolCalls.map((tc) => ({ id: tc.id, name: tc.name, args: safeParseArgs(tc.arguments) }));
    const results = await dispatchAll(calls, tools, { signal, context: null, emit }, { approve: allowAll });
    if (narrateTimer) clearTimeout(narrateTimer);
    if (signal.aborted) return "(cancelled)";
    for (const r of results) messages.push({ role: "tool", ...asMessage(r) });
  }
  return "(couldn't pin it down in a few steps — tell the user you came up short)";
}
