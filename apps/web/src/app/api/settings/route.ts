import { timingSafeEqual } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import { NextResponse } from "next/server";
import { cleanAssistantName, DEFAULT_ASSISTANT_NAME, parseCallLines, withMissingDefaults } from "@companion/shared";
import { listWslDistros } from "@companion/shared/node";
import { getAllSettings, getSetting, listProviders, setSetting } from "@companion/db";
import { isLoopbackUrl, normalizeOllamaUrl, resolveApiMode } from "@companion/harness/registry";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Provider + model are chosen live in Settings; nothing hardcoded. Live effort
// defaults to "auto" (lowest the model supports → smoothest voice).
const DEFAULTS = { liveEffort: "auto", assistantName: DEFAULT_ASSISTANT_NAME };
const KEYS = ["liveModel", "liveProviderId", "liveEffort", "ollamaBaseUrl", "nousBaseUrl", "agentCwd", "workspaceRoot", "customInstructions", "assistantName", "displayName", "narrateProgress", "proactivePresence", "chatHistory", "defaultAgent", "defaultAgentModel", "defaultAgentEffort", "wslDistro", "showReasoning", "siteShowReasoning", "clonedVoices", "hostedBrains", "siteFreeName", "providerDisplayNames", "characterVoices", "callLines", "callLine", "alwaysAllowDefault"];

/** Alice's default working folder (~/Documents/Alice). Reported, never created
 *  here: the agent creates it on first use. `workspaceRootDefault` rides along
 *  so Settings can tell "the default" from a folder the person picked. */
const workspaceRootDefault = (): string => path.join(homedir(), "Documents", "Alice");
const effectiveWorkspaceRoot = (): string => getSetting("workspaceRoot")?.trim() || workspaceRootDefault();

/** A working folder as an absolute path: `~/x` and bare relatives root at home. */
function absoluteFolder(v: string): string {
  const s = v.trim();
  if (s === "~") return homedir();
  if (s.startsWith("~/") || s.startsWith("~\\")) return path.join(homedir(), s.slice(2));
  return path.isAbsolute(s) ? s : path.join(homedir(), s);
}
// Per-agent config keys (acpCommand:<id> ACP override, agentHidden:<id>
// visibility toggle) are also readable/writable.
const PREFIXES = ["acpCommand:", "agentHidden:"];

const isExposed = (k: string) => KEYS.includes(k) || PREFIXES.some((p) => k.startsWith(p));

// The store holds per-chat state and the agent's own keys alongside UI settings
// (secret ones live encrypted elsewhere). NEVER dump the whole blob to the
// browser: return only the keys the settings UI legitimately reads.
function exposedSettings() {
  const all = getAllSettings();
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(all)) if (isExposed(k)) out[k] = v;
  return out;
}

// An acpCommand override is spawned verbatim (services/agent/src/agents/acp-agent.ts).
// Even though the settings route is loopback-only, an in-origin prompt-injected
// HTML canvas could PUT here — so constrain the value to a plain argv with no shell
// metacharacters, so it can never become `bash -c …` / `curl … | sh`. spawn() runs
// without a shell, so a value that survives this can only launch a named program
// with named args (npx/uvx/agent/opencode + package/version tokens).
function isSafeAcpCommand(v: string): boolean {
  if (v.length > 512) return false;
  const tokens = v.trim().split(/\s+/);
  if (!tokens.length || !tokens[0]) return false;
  // Each token: program name, package spec, flag, version, or path — no shell
  // metacharacters, quotes, whitespace-in-arg, or control chars.
  return tokens.every((t) => /^[A-Za-z0-9@._:/+=\[\]~-]+$/.test(t));
}

// An Ollama address off this computer receives the screen content Flow and Chat
// send it, and page script (that same canvas) can PUT here. So only the desktop
// app's main process may store one, after a native dialog the person answered:
// it sends a per-launch secret that lives in this server's env and never reaches
// a page (apps/desktop/main.cjs, openlive:confirm-ollama-url). Without that
// secret (a plain browser, dev), only this computer's own addresses save.
function confirmedByPerson(req: Request): boolean {
  const secret = Buffer.from(process.env.OPENLIVE_SETTINGS_SECRET?.trim() || "");
  const sent = Buffer.from(req.headers.get("x-openlive-confirmed") || "");
  return secret.length > 0 && sent.length === secret.length && timingSafeEqual(sent, secret);
}

/** One-time heal, stored in this store itself: a Cast list saved before a default
 *  line existed (Maria Nvidia, Radius…) gains the missing defaults once, and the
 *  merged list is written back — so the next reload shows them from the store,
 *  not from a browser merge that vanishes. After this runs, the saved list is
 *  the whole truth again: a row removed in Cast and saved stays removed. */
const CALL_LINES_SEEDED = "callLinesSeededV4";
async function ensureCallLinesSeeded(): Promise<void> {
  if (getSetting(CALL_LINES_SEEDED) === "1") return;
  await setSetting("callLines", JSON.stringify(withMissingDefaults(parseCallLines(getSetting("callLines")))));
  await setSetting(CALL_LINES_SEEDED, "1");
}

export async function GET() {
  await ensureCallLinesSeeded();
  return NextResponse.json({ ...DEFAULTS, ...exposedSettings(), workspaceRoot: effectiveWorkspaceRoot(), workspaceRootDefault: workspaceRootDefault() });
}

export async function PUT(req: Request) {
  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }
  if (!body || typeof body !== "object") return NextResponse.json({ error: "Expected a JSON object" }, { status: 400 });
  // A model picked under the default provider belongs to it. Saved alone, the
  // turn ignores it and runs that provider's default model instead.
  if (typeof body.liveModel === "string" && body.liveModel && typeof body.liveProviderId !== "string" && !getSetting("liveProviderId")) {
    body.liveProviderId = resolveApiMode(getAllSettings(), listProviders()).provider.id;
  }
  for (const [k, v] of Object.entries(body)) {
    if (typeof v !== "string" || !isExposed(k)) continue;
    if (k.startsWith("acpCommand:") && v.trim() && !isSafeAcpCommand(v)) {
      return NextResponse.json({ error: `Rejected unsafe command for ${k}` }, { status: 400 });
    }
    // The assistant's name lands in system prompts on both servers, so it is
    // cleaned (frame characters out, length capped) exactly as readers clean it.
    if (k === "assistantName") {
      await setSetting(k, cleanAssistantName(v));
      continue;
    }
    // The working folder lands in system prompts and file tools on this
    // computer, so it is stored as the absolute path it means. Empty goes
    // back to the default (~/Documents/Alice, via effectiveWorkspaceRoot).
    if (k === "workspaceRoot") {
      if (v.length > 1024 || /[\0\r\n]/.test(v)) {
        return NextResponse.json({ error: "That working folder path is too long or has line breaks in it." }, { status: 400 });
      }
      await setSetting(k, v.trim() ? absoluteFolder(v) : "");
      continue;
    }
    if (k === "hostedBrains" && v.length > 16_000) return NextResponse.json({ error: "That website map is too large." }, { status: 400 });
    if (k === "siteFreeName" && v.length > 60) return NextResponse.json({ error: "That name is too long." }, { status: 400 });
    // Names the distro every agent is launched in: only one wsl.exe lists, and never an option-looking name.
    if (k === "wslDistro" && v.trim() && (v.trim().startsWith("-") || !(await listWslDistros()).includes(v.trim()))) {
      return NextResponse.json({ error: `Rejected unknown WSL distro for ${k}` }, { status: 400 });
    }
    // Stored as the server root, so every caller appends its own path to one
    // spelling of it. Empty goes back to the default address.
    if (k === "ollamaBaseUrl" && v.trim()) {
      const url = normalizeOllamaUrl(v);
      if (!url) return NextResponse.json({ error: "Enter an http:// or https:// address, like http://localhost:11434." }, { status: 400 });
      // Re-saving the address already stored exposes nothing new.
      if (!isLoopbackUrl(url) && url !== normalizeOllamaUrl(getSetting(k) ?? "") && !confirmedByPerson(req)) {
        return NextResponse.json({ error: "An address off this computer has to be confirmed in the Imperial Daily desktop app." }, { status: 403 });
      }
      await setSetting(k, url);
      continue;
    }
    // The Nous proxy is a loopback helper (Hermes' subscription proxy); pointing
    // inference anywhere else under this key would send the proxy token there.
    if (k === "nousBaseUrl" && v.trim()) {
      const url = normalizeOllamaUrl(v);
      if (!url || !isLoopbackUrl(url)) return NextResponse.json({ error: "The Nous proxy address must be on this computer, like http://127.0.0.1:8645." }, { status: 400 });
      await setSetting(k, url);
      continue;
    }
    await setSetting(k, v);
  }
  // A Cast save is authoritative from here on: never re-seed over it.
  if (typeof body.callLines === "string") await setSetting(CALL_LINES_SEEDED, "1");
  return NextResponse.json({ ...DEFAULTS, ...exposedSettings(), workspaceRoot: effectiveWorkspaceRoot(), workspaceRootDefault: workspaceRootDefault() });
}
