// Coding hands for the companion: delete (to trash), move, mkdir, run, and
// skills — the basics a coding agent has. Every effect runs in the Rust
// alice-actions binary (native/alice-actions): this file owns the tool
// shapes, the approval `confirm` lines, and the existing workspace fence;
// the binary re-checks confinement itself. Chat (project) sessions only
// for the mutating hands; skills reading is available anywhere.

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { connect } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { confine, root, within } from "./files.js";
import { irreversibleShell } from "./risk.js";
import { blockedArgv, blockedShell } from "./security.js";
import type { Tool, ToolCtx, ToolResult } from "./types.js";

const t = (output: string): ToolResult<null> => ({ content: [{ type: "text", text: output }], details: null });
const fail = (why: string): never => { throw new Error(why); };

export function actionsBinPath(): string {
  const fromEnv = process.env.ALICE_ACTIONS_BIN?.trim();
  if (fromEnv) return fromEnv;
  const release = fileURLToPath(new URL(`../../../../native/alice-actions/target/release/alice-actions${process.platform === "win32" ? ".exe" : ""}`, import.meta.url));
  if (existsSync(release)) return release;
  return fileURLToPath(new URL(`../../../../native/alice-actions/target/debug/alice-actions${process.platform === "win32" ? ".exe" : ""}`, import.meta.url));
}

interface ActionReply {
  ok: boolean;
  error?: string;
  trashed?: string;
  is_dir?: boolean;
  exit_code?: number | null;
  stdout?: string;
  stderr?: string;
  timed_out?: boolean;
  content?: string;
  name?: string;
}

/** One op against the Rust binary, JSON in/out. Rejects with the binary's own refusal text. */
function runAction<T = ActionReply>(rootDir: string, op: string, payload: unknown, timeoutMs = 15_000): Promise<T> {
  const bin = actionsBinPath();
  return new Promise((resolve, reject) => {
    const child = execFile(bin, ["--root", rootDir, op], { timeout: timeoutMs, maxBuffer: 4 * 1_048_576 }, (err, stdout, stderr) => {
      const text = String(stdout ?? "").trim();
      if (!text) {
        const detail = String(stderr ?? "").trim().slice(0, 300) || err?.message || "no output";
        reject(new Error(`The coding hands binary (native/alice-actions) is not built or did not answer (${detail}). Build it with: cargo build --release --manifest-path native/alice-actions/Cargo.toml`));
        return;
      }
      try {
        resolve(JSON.parse(text) as T);
      } catch {
        reject(new Error(`The coding hands binary answered something unreadable: ${text.slice(0, 200)}`));
      }
    });
    child.stdin?.end(JSON.stringify(payload ?? {}));
  });
}

/** Path as given, whitespace intact: folder names may end in a space ("DELETE ME "). Only emptiness is rejected. */
const relPath = (v: unknown) => {
  const s = String(v ?? "");
  return s.trim() ? s : fail("No path given.");
};
/** Project sessions, plus whole-computer mode (fence at /). Flow's home fence stays out. */
const inProject = (s: { workspace?: () => string; fence?: () => string }) => !!s.workspace && (!s.fence || s.fence() === "/");
/** The workspace root as the confined base, and an abs path back to its workspace-relative form. */
function relOf(ctx: ToolCtx, abs: string): string {
  const base = confine(root(ctx), "")!;
  return path.relative(base, abs) || ".";
}
function checkedRel(ctx: ToolCtx, rel: string): string {
  return relOf(ctx, within(ctx, rel));
}

const deletePath: Tool<{ path: string }, null> = {
  name: "delete_path",
  group: "files",
  description: "Move a file or folder to the trash folder (.alice-trash; nothing is permanently deleted, so it can be moved back). The path is workspace-relative (home folder when none is picked — Desktop/DELETE ME works) or, in whole-computer mode, absolute anywhere. The user approves first.",
  parameters: { type: "object", properties: { path: { type: "string", description: "Relative path inside the workspace" } }, required: ["path"], additionalProperties: false },
  available: inProject,
  confirm: (a) => `move ${relPath(a.path)} to the trash folder in your workspace (recoverable)`,
  consequential: (a) => `delete ${relPath(a.path)} (it goes to the trash folder, so it can be moved back)`,
  precheck: (args, ctx) => { within(ctx, relPath(args.path)); },
  promptGuidelines: [
    "`delete_path` never permanently deletes: it moves the file or folder to `.alice-trash` inside the workspace. Use it when asked to delete or clean up, after the user approves. When asked, call it in that same reply — do not only announce that you will. Absolute paths work in whole-computer mode (/Users/<you>/Desktop/Pong); relatives start in the picked folder, or in your working folder when none was picked (home-folder names like Desktop/ start at home).",
  ],
  async execute(args, ctx) {
    const rel = checkedRel(ctx, relPath(args.path));
    const r = await runAction(root(ctx), "delete", { path: rel });
    if (!r.ok) fail(r.error || "Could not delete that.");
    return t(`Moved ${rel} to ${r.trashed ?? ".alice-trash"}${r.is_dir ? " (folder)" : ""}.`);
  },
};

const movePath: Tool<{ from: string; to: string }, null> = {
  name: "move_path",
  group: "files",
  description: "Move or rename a file or folder (workspace-relative, or absolute anywhere in whole-computer mode). Fails if the destination already exists. The user approves first.",
  parameters: {
    type: "object",
    properties: {
      from: { type: "string", description: "Current relative path inside the workspace" },
      to: { type: "string", description: "New relative path inside the workspace" },
    },
    required: ["from", "to"],
    additionalProperties: false,
  },
  available: inProject,
  confirm: (a) => `move ${relPath(a.from)} to ${relPath(a.to)} in your workspace`,
  precheck: (args, ctx) => { within(ctx, relPath(args.from)); within(ctx, relPath(args.to)); },
  promptGuidelines: [
    "`move_path` puts a file where it belongs: if you wrote something to the wrong place (a Pong file in the home folder when the user said desktop), move it instead of rewriting it. It also renames.",
  ],
  async execute(args, ctx) {
    const from = checkedRel(ctx, relPath(args.from));
    const to = checkedRel(ctx, relPath(args.to));
    const r = await runAction(root(ctx), "move", { from, to });
    if (!r.ok) fail(r.error || "Could not move that.");
    return t(`Moved ${from} to ${to}.`);
  },
};

const makeDir: Tool<{ path: string }, null> = {
  name: "make_dir",
  group: "files",
  description: "Create a folder (and any parents): workspace-relative (home folder when none is picked) or absolute anywhere in whole-computer mode. The user approves first.",
  parameters: { type: "object", properties: { path: { type: "string", description: "Relative folder path inside the workspace" } }, required: ["path"], additionalProperties: false },
  available: inProject,
  confirm: (a) => `create folder ${relPath(a.path)} in your workspace`,
  precheck: (args, ctx) => { within(ctx, relPath(args.path)); },
  async execute(args, ctx) {
    const rel = checkedRel(ctx, relPath(args.path));
    const r = await runAction(root(ctx), "mkdir", { path: rel });
    if (!r.ok) fail(r.error || "Could not create that folder.");
    return t(`Created folder ${rel}.`);
  },
};

const runCommand: Tool<{ argv: string[]; cwd?: string; timeout_s?: number }, null> = {
  name: "run_command",
  group: "files",
  description: "Run a command inside the workspace and return its output — the build/test loop for code you wrote: [\"cargo\",\"test\"], [\"pnpm\",\"test\"], [\"python3\",\"script.py\"], [\"open\",\"Desktop/Pong.html\"] to open a file or app. No shell: an argv array only; binaries are allowlisted (cargo, node, pnpm, npm, python3, git, ls, open…). The user approves first.",
  parameters: {
    type: "object",
    properties: {
      argv: { type: "array", items: { type: "string" }, description: "Command and arguments, e.g. [\"cargo\", \"test\"]" },
      cwd: { type: "string", description: "Folder inside the workspace to run in (optional; default workspace root)" },
      timeout_s: { type: "number", description: "Seconds before the command is stopped (optional; default 120, max 600)" },
    },
    required: ["argv"],
    additionalProperties: false,
  },
  available: inProject,
  confirm: (a) => `run ${Array.isArray(a.argv) ? a.argv.join(" ") : "a command"} in your workspace`,
  consequential: (a) => irreversibleShell((Array.isArray(a.argv) ? a.argv : []).join(" ")),
  precheck: (args, ctx) => {
    if (!Array.isArray(args.argv) || !args.argv.length || args.argv.some((x) => typeof x !== "string" || !String(x))) {
      fail("run_command needs argv: an array of strings like [\"cargo\", \"test\"].");
    }
    const blocked = blockedArgv(args.argv as string[]);
    if (blocked) fail(blocked);
    if (args.cwd) within(ctx, String(args.cwd));
  },
  promptGuidelines: [
    "Code loop: write_file/edit_file the change, then run_command to build and test it ([\"cargo\",\"test\"], [\"pnpm\",\"test\"], [\"python3\",\"script.py\"]), read the output, and fix what failed. Report the result from the command's actual output only.",
    "run_command takes an argv array — no shell, pipes or redirects. Allowed binaries: cargo, node, pnpm, npm, npx, python3, git, ls, echo, cat, pwd.",
  ],
  async execute(args, ctx) {
    const argv = (Array.isArray(args.argv) ? args.argv : []).map(String);
    if (!argv.length) fail("run_command needs argv: an array of strings like [\"cargo\", \"test\"].");
    const blocked = blockedArgv(argv);
    if (blocked) fail(blocked);
    const cwd = args.cwd ? checkedRel(ctx, String(args.cwd)) : undefined;
    const timeoutS = typeof args.timeout_s === "number" && args.timeout_s > 0 ? Math.min(args.timeout_s, 600) : 120;
    const r = await runAction(root(ctx), "run", { argv, ...(cwd && cwd !== "." ? { cwd } : {}), timeout_s: timeoutS }, (timeoutS + 15) * 1000);
    if (!r.ok && r.error) fail(r.error);
    const out = [r.stdout, r.stderr].filter(Boolean).join("\n").trimEnd();
    const head = r.timed_out ? `Timed out after ${timeoutS}s.` : `Exit code ${r.exit_code ?? "?"}.`;
    return t(out ? `${head}\n${out}` : head);
  },
};

/** ── Persistent shell (native/alice-shell) ────────────────────────────────
 *  One zsh per conversation behind a 0600 unix socket: cwd and variables
 *  survive between calls, pipes/&&/redirects work, binaries stay
 *  allowlisted in Rust. Fail-open like alice-bus: no daemon → a readable
 *  refusal telling the model to use run_command, never a wedged turn. */
function shellSocketCandidates(): string[] {
  const env = process.env.ALICE_SHELL_SOCK?.trim();
  if (env) return [env];
  const out: string[] = [];
  const home = process.env.OPENLIVE_HOME?.trim();
  if (home) out.push(path.join(home, "shell.sock"));
  const data = process.env.OPENLIVE_DATA_DIR?.trim();
  if (data) out.push(path.join(data, "shell.sock"));
  out.push(path.join(homedir(), ".openlive", "shell.sock"));
  try {
    out.push(fileURLToPath(new URL("../../../../data/shell.sock", import.meta.url)));
  } catch { /* candidates above stand */ }
  return out;
}

/** One shell per session: keyed by the session's workspace function
 *  identity, which is stable for a call's life and distinct per call. */
const shellSessions = new WeakMap<object, string>();
let shellSessionSeq = 0;
function shellSessionId(ctx: ToolCtx): string {
  const key = (ctx.workspace ?? ctx.fence) as object | undefined;
  if (!key) return "default";
  let id = shellSessions.get(key);
  if (!id) {
    id = `s${++shellSessionSeq}`;
    shellSessions.set(key, id);
  }
  return id;
}

interface ShellReply {
  ok: boolean;
  exit_code?: number | null;
  stdout?: string;
  cwd?: string;
  timed_out?: boolean;
  error?: string;
}

function shellExec(sockPath: string, payload: unknown, timeoutMs: number): Promise<ShellReply> {
  return new Promise((resolve, reject) => {
    const sock = connect(sockPath);
    let buf = "";
    const timer = setTimeout(() => { sock.destroy(); reject(new Error("shell timed out")); }, timeoutMs);
    sock.on("connect", () => sock.end(`${JSON.stringify(payload)}\n`));
    sock.on("data", (d) => { buf += String(d); });
    sock.on("end", () => {
      clearTimeout(timer);
      try { resolve(JSON.parse(buf.trim()) as ShellReply); }
      catch { reject(new Error("the shell daemon answered something unreadable")); }
    });
    sock.on("error", (e) => { clearTimeout(timer); reject(e); });
  });
}

const shellTool: Tool<{ command: string; timeout_s?: number }, null> = {
  // `shell` is already the computer-use helper's tool name; this is the
  // persistent coding shell, so it carries its own name.
  name: "run_shell",
  group: "files",
  description: "Run a shell command in your persistent shell session and return its output. The shell REMEMBERS: cd into a folder and it stays there for your next shell call; variables you set survive too. Pipes, redirects and && work (e.g. \"cd Desktop && node --check invaders.html\", \"cargo test 2>&1 | tail -20\"). Binaries are allowlisted (cargo, node, pnpm, npm, npx, python3, git, ls, echo, cat, pwd, open, plus everyday utilities); command substitution $(…) is refused. The user approves first. For a single argv run with no shell features, run_command does the same job.",
  parameters: {
    type: "object",
    properties: {
      command: { type: "string", description: "The shell command line, e.g. \"cd src && cargo test\"" },
      timeout_s: { type: "number", description: "Seconds before the command is stopped (optional; default 120, max 600). The shell session itself survives a timeout." },
    },
    required: ["command"],
    additionalProperties: false,
  },
  available: inProject,
  confirm: (a) => `run in your shell: ${String(a.command ?? "").trim().slice(0, 140)}`,
  consequential: (a) => irreversibleShell(String(a.command ?? "")),
  precheck: (args, ctx) => {
    if (!String(args.command ?? "").trim()) fail("shell needs a command: a string like \"cd src && cargo test\".");
    const blocked = blockedShell(String(args.command ?? ""));
    if (blocked) fail(blocked);
    root(ctx);
  },
  promptGuidelines: [
    "Your shell remembers where you cd'd: `cd ~/Documents/Alice` once, then plain `node --check invaders.html` next call — no repeating the path. Chain with &&, pipe output to tail/grep when it's long, and read the cwd the result reports.",
    "Code loop with the shell: write_file/edit_file → shell to build and test (\"cargo test\", \"pnpm test\", \"node --check file.js\") → read the output → fix. Report results from the command's actual output only. If the shell daemon is down, fall back to run_command with an argv array.",
  ],
  async execute(args, ctx) {
    const command = String(args.command ?? "").trim();
    if (!command) fail("shell needs a command: a string like \"cd src && cargo test\".");
    const blocked = blockedShell(command);
    if (blocked) fail(blocked);
    const timeoutS = typeof args.timeout_s === "number" && args.timeout_s > 0 ? Math.min(args.timeout_s, 600) : 120;
    const fenceRoot = root(ctx);
    const wsAbs = path.resolve(ctx.workspace?.().trim() || fenceRoot);
    const payload = { op: "exec", session: shellSessionId(ctx), root: fenceRoot, cwd: wsAbs, command, timeout_s: timeoutS };
    const candidates = shellSocketCandidates();
    let lastErr = "";
    let daemonRefusal: string | null = null;
    for (const sockPath of candidates) {
      if (!existsSync(sockPath)) continue;
      try {
        const r = await shellExec(sockPath, payload, (timeoutS + 15) * 1000);
        // The daemon answered and refused (allowlist, root escape, …):
        // that refusal IS the result — never dress it as "daemon down".
        if (r.error && !r.stdout) { daemonRefusal = r.error; break; }
        const head = r.timed_out ? `Timed out after ${timeoutS}s (shell session kept, cwd unchanged).` : `Exit code ${r.exit_code ?? "?"}.`;
        const where = r.cwd ? `\ncwd: ${r.cwd}` : "";
        return t(r.stdout ? `${head}${where}\n${r.stdout}` : `${head}${where}`);
      } catch (e: any) {
        lastErr = String(e?.message ?? e);
      }
    }
    if (daemonRefusal) return fail(daemonRefusal);
    return fail(`Your persistent shell is not running (${lastErr || "no socket found"}). Use run_command with an argv array instead — it runs the same allowlisted binaries without a shell.`);
  },
};

const skillList: Tool<Record<string, never>, null> = {
  name: "skill_list",
  group: "skills",
  description: "List the skills available to you (SKILL.md playbooks installed for coding agents: the workspace .agents/skills, then your home skill folders). Read-only. When a task matches a skill, read it with skill_read before acting and follow it.",
  parameters: { type: "object", properties: {}, additionalProperties: false },
  readOnly: true,
  promptGuidelines: [
    "Skills teach recurring work (traps, steps, verify commands). For a task that matches a listed skill, call skill_read first and follow that playbook with your file and run tools. Or call skill_match with the user's own words to rank skills for this request.",
  ],
  async execute(_args, ctx) {
    const dir = ctx.workspace?.() || ".";
    const list = await runAction<{ name: string; description: string }[]>(dir, "skills_list", {});
    if (!Array.isArray(list) || !list.length) return t("No skills installed.");
    return t(list.map((s) => `- ${s.name}${s.description ? `: ${s.description}` : ""}`).join("\n"));
  },
};

const skillRead: Tool<{ name: string }, null> = {
  name: "skill_read",
  group: "skills",
  description: "Read one skill's SKILL.md by name (from skill_list) and return its full text, so you can follow that playbook for this task. Read-only.",
  parameters: { type: "object", properties: { name: { type: "string", description: "Skill name exactly as skill_list showed it" } }, required: ["name"], additionalProperties: false },
  readOnly: true,
  async execute(args, ctx) {
    const name = String(args?.name ?? "").trim() || fail("No skill name given.");
    const dir = ctx.workspace?.() || ".";
    const r = await runAction(dir, "skill_read", { name });
    if (!r.ok) fail(r.error || "Could not read that skill.");
    return t(r.content ?? "");
  },
};

const skillMatch: Tool<{ query: string; limit?: number }, null> = {
  name: "skill_match",
  group: "skills",
  description: "Rank skills by how well they fit a request, from its name, description and when-to-use text. Give it the user's own words; returns the best matches with scores. Read-only; call skill_read for the winning skill's full text.",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "The request to match skills against (the user's words work best)" },
      limit: { type: "number", description: "How many matches to return (optional; default 3, max 10)" },
    },
    required: ["query"],
    additionalProperties: false,
  },
  readOnly: true,
  async execute(args, ctx) {
    const query = String(args?.query ?? "").trim() || fail("No query given.");
    const dir = ctx.workspace?.() || ".";
    const r = await runAction<{ ok: boolean; matches?: { name: string; score: number; description: string }[]; error?: string }>(
      dir,
      "skill_match",
      { query, ...(typeof args.limit === "number" ? { limit: args.limit } : {}) },
    );
    if (!r.ok) fail(r.error || "Skill matching failed.");
    if (!r.matches?.length) return t("No skill matches that request.");
    return t(r.matches.map((m) => `- ${m.name} (score ${m.score}): ${m.description}`).join("\n"));
  },
};

const skillResource: Tool<{ name: string; path: string }, null> = {
  name: "skill_resource",
  group: "skills",
  description: "Read one bundled file from a skill's folder (its references, templates or scripts) by skill name and the file's path inside that folder, e.g. templates/page.html. Read-only; paths cannot escape the skill folder.",
  parameters: {
    type: "object",
    properties: {
      name: { type: "string", description: "Skill name exactly as skill_list showed it" },
      path: { type: "string", description: "File path inside the skill folder, e.g. templates/page.html" },
    },
    required: ["name", "path"],
    additionalProperties: false,
  },
  readOnly: true,
  async execute(args, ctx) {
    const name = String(args?.name ?? "").trim() || fail("No skill name given.");
    const rel = String(args?.path ?? "").trim() || fail("No resource path given.");
    const dir = ctx.workspace?.() || ".";
    const r = await runAction(dir, "skill_resource", { name, path: rel });
    if (!r.ok) fail(r.error || "Could not read that resource.");
    return t(r.content ?? "");
  },
};

/**
 * One compact prompt hint for this turn: the top skill matches for the
 * user's words, or "" when nothing fits or the binary cannot answer.
 * Fail-open and fast — the runner awaits it only when ALICE_SKILL_MATCH=1.
 */
export async function skillMatchHint(query: string, workspaceDir: string): Promise<string> {
  try {
    const r = await runAction<{ ok: boolean; matches?: { name: string; description: string }[] }>(
      workspaceDir || ".",
      "skill_match",
      { query, limit: 3 },
      800,
    );
    if (!r.ok || !r.matches?.length) return "";
    const lines = r.matches.map((m) => `- ${m.name}: ${m.description.slice(0, 80)}`);
    return `\n\nPotentially relevant skills for this request (skill_read one only if it truly fits):\n${lines.join("\n")}`;
  } catch {
    return "";
  }
}

export const ACTION_TOOLS: Tool[] = [deletePath, movePath, makeDir, runCommand, shellTool, skillList, skillRead, skillMatch, skillResource];
