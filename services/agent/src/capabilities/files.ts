import { execFile, execFileSync } from "node:child_process";
import { readFile, readdir, stat } from "node:fs/promises";
import { realpathSync, existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkpointed, lineDelta } from "./checkpoints.js";
import { sensitivePath } from "./security.js";
import type { Tool, ToolCtx, ToolResult } from "./types.js";

// File tools, scoped to the conversation's workspace folder, or for Flow to the
// user's home with relative paths starting in Flow's own folder. Reads are free;
// writes and edits say what they are about to do, so a policy that asks first
// can, and each keeps the file as it was (checkpoints.ts). Every path is
// confined to that root: a request that escapes it lexically (../, an
// absolute path elsewhere) OR through a symlink inside the workspace is refused
// before any fs call.

const MAX_READ = 100_000;   // chars returned from read_file (rest truncated)
const MAX_FILE = 2_000_000; // refuse to read files larger than this (likely binary)

const t = (output: string): ToolResult<null> => ({ content: [{ type: "text", text: output }], details: null });
/** Thrown, so dispatch hands it back as the error result the model reads. */
const fail = (why: string): never => { throw new Error(why); };

const safeReal = (p: string): string | null => { try { return realpathSync.native(p); } catch { return null; } };

/** Comments that announce code which is not there ("…would go here"). A file
 *  carrying one is a skeleton, not the thing asked for — the model that wrote
 *  invaders.html shipped exactly that and said it was opening it. Matched on
 *  the announcing phrases only, so ordinary copy ("placeholder=" attributes,
 *  a todo list's TODOs) never trips it. Exported for its test. */
const STUB_PHRASES = [
  /\b(?:would|could|should) go here\b/i,
  /\b(?:add|insert|implement|put)\s+(?:the\s+)?(?:logic|code|handling|movement|collision|shooting|event listeners?|game loop)\s+here\b/i,
  /for\s+(?:simplicity|brevity|now)\b[^.\n]{0,60}\b(?:minimal|stub|skipped|omitted|left out)\b/i,
  /\bplaceholder\b[^.\n]{0,40}\b(?:for now|later|to be implemented|implement)/i,
  /\bnot\s+(?:yet\s+)?(?:implemented|included)\b/i,
];
export function stubMarkers(content: string): string[] {
  return STUB_PHRASES.flatMap((re) => [...content.matchAll(new RegExp(re.source, "gi"))].map((m) => m[0].trim()));
}
/** Refuse a stub, so dispatch hands the model back the chance to write it whole. */
export function assertComplete(content: string): void {
  const stubs = stubMarkers(content);
  if (stubs.length) fail(`That file has comments where code should be (${stubs.map((s) => `"${s}"`).join(", ")}), so it would not actually work. Write the complete file this same reply — real input handling, the full loop, no stubs — then try again.`);
}

/** Resolve `rel` under `root`, or null if it escapes the root. Exported for the
 *  self-check — this is the security fence, so it gets a runnable test.
 *  Two fences: a lexical prefix check, then a realpath check on the deepest
 *  existing ancestor (so a symlink inside the workspace pointing out — or a
 *  write into a symlinked dir — resolves out and is refused). */
export function confine(root: string, rel: string): string | null {
  if (!root) return null;
  const base = safeReal(path.resolve(root)) ?? path.resolve(root);
  // At the filesystem root the prefix is "/" itself — base + sep would be
  // "//", which nothing starts with, refusing the whole computer.
  const prefix = base.endsWith(path.sep) ? base : base + path.sep;
  const abs = path.resolve(base, rel || ".");
  if (abs !== base && !abs.startsWith(prefix)) return null;
  // Realpath fence: walk down from base toward abs to the deepest EXISTING
  // component (a write target may not exist yet), resolve symlinks, and require
  // it still inside base. Never probes above base.
  let probe = abs;
  while (probe !== base && !existsSync(probe)) probe = path.dirname(probe);
  if (!existsSync(probe)) return abs; // workspace itself doesn't exist yet — lexical fence only
  const real = safeReal(probe);
  if (real === null) return null;
  if (real !== base && !real.startsWith(prefix)) return null;
  return abs;
}

/** The folder the file tools are confined to, which edits are also kept against. */
export const root = (ctx: Pick<ToolCtx, "workspace" | "fence">) => (ctx.fence ?? ctx.workspace!)().trim() || fail("No workspace folder is set for this call. Ask the user to pick a project folder from the folder menu in the top bar, then try again.");

/** First segments that name a folder of the home folder itself ("Desktop/Pong"). */
const HOME_TOP_LEVEL = new Set(["desktop", "documents", "downloads", "pictures", "movies", "music", "library", "applications"]);
const namesHomeFolder = (rel: string): boolean =>
  HOME_TOP_LEVEL.has((rel.replace(/^\.[\\/]/, "").split(/[\\/]/)[0] ?? "").toLowerCase());

/**
 * `rel` resolved and confined. Under a wider fence, `~` is the home folder and a
 * relative path starts in the workspace — except in whole-computer mode (fence
 * at the filesystem root), where a path naming a home folder ("Desktop/Pong",
 * "on my desktop") still anchors at home even though the working folder now
 * defaults to ~/Documents/Alice. Every other relative path starts in the
 * workspace. `homeDir` is injectable for tests.
 */
export function within(ctx: Pick<ToolCtx, "workspace" | "fence">, rel: string, homeDir: string = homedir()): string {
  const fence = root(ctx);
  if (!ctx.fence) {
    const abs = confine(fence, rel) ?? fail("That path is outside the workspace folder, which is not allowed.");
    const secret = sensitivePath(abs, homeDir);
    if (secret) fail(`That path is protected: ${secret}.`);
    return abs;
  }
  const tilde = rel === "~" || rel.startsWith("~/") || rel.startsWith("~\\");
  const atRoot = fence === path.parse(fence).root;
  const homeNamed = !tilde && !path.isAbsolute(rel) && atRoot && namesHomeFolder(rel);
  // `~` is the home folder the fence knows: the fence itself when it stops at
  // home (Flow), the real home when the fence is the whole computer.
  const target = tilde
    ? path.join(atRoot ? homeDir : fence, rel.slice(1).replace(/^[\\/]/, ""))
    : path.isAbsolute(rel)
      ? rel
      : homeNamed
        ? path.join(homeDir, rel)
        : path.join(path.relative(fence, ctx.workspace?.().trim() || homeDir), rel);
  const abs = confine(fence, target) ?? fail("That path is outside your home folder, which is not allowed.");
  const secret = sensitivePath(abs, homeDir);
  if (secret) fail(`That path is protected: ${secret}.`);
  return abs;
}

/** ── Read-before-edit tracking (opencode-go's edit.go guard) ──────────────
 *  Edit refuses a file this process has never read or written through the
 *  file tools, and refuses one whose mtime moved since that read — the two
 *  classic causes of a snippet landing in the wrong place. Keyed by
 *  absolute path; checkpoints.ts `undo_edit` re-notes after its writes. */
const touchedFiles = new Map<string, number>();
export function noteFileTouched(abs: string): void {
  try { touchedFiles.set(abs, statSync(abs).mtimeMs); } catch { /* noted on next read */ }
}

/** Refuse an edit to a file never read/written here, or changed since. */
async function assertFresh(abs: string): Promise<void> {
  const seen = touchedFiles.get(abs);
  if (seen === undefined) {
    return fail("Read that file with read_file before editing it — editing blind lands snippets in the wrong place. Read it first, then edit.");
  }
  const now = (await stat(abs).catch(() => null))?.mtimeMs;
  if (now !== undefined && now > seen) {
    return fail("That file changed since you read it (it was edited outside this call). Read it again so your snippet matches the current file.");
  }
}

/** ── Fuzzy edit via the Rust alice-actions `edit` op ─────────────────────
 *  The ladder (exact → punctuation-folded → per-line, CRLF-preserving)
 *  lives in native/alice-actions/src/edit.rs. Fail-open: binary missing or
 *  unreadable → the exact-match `matchOnce` behaviour this file had. */
function actionsBinPath(): string {
  const fromEnv = process.env.ALICE_ACTIONS_BIN?.trim();
  if (fromEnv) return fromEnv;
  const release = fileURLToPath(new URL(`../../../../native/alice-actions/target/release/alice-actions${process.platform === "win32" ? ".exe" : ""}`, import.meta.url));
  if (existsSync(release)) return release;
  return fileURLToPath(new URL(`../../../../native/alice-actions/target/debug/alice-actions${process.platform === "win32" ? ".exe" : ""}`, import.meta.url));
}

interface FuzzyEditReply { ok: boolean; error?: string; content?: string; strategy?: string; matches?: number; added?: number; removed?: number }

function fuzzyEditSync(rootDir: string, content: string, find: string, replace: string, replaceAll: boolean): FuzzyEditReply | null {
  try {
    const out = execFileSync(actionsBinPath(), ["--root", rootDir, "edit"], {
      timeout: 3000,
      maxBuffer: 8 * 1_048_576,
      input: JSON.stringify({ content, find, replace, replace_all: replaceAll }),
    });
    return JSON.parse(String(out)) as FuzzyEditReply;
  } catch (e: any) {
    // A refusal still prints JSON on stdout before exiting 1.
    const text = String(e?.stdout ?? "").trim();
    if (text) { try { return JSON.parse(text) as FuzzyEditReply; } catch { /* fall through */ } }
    return null;
  }
}

function fuzzyEditAsync(rootDir: string, content: string, find: string, replace: string, replaceAll: boolean): Promise<FuzzyEditReply | null> {
  return new Promise((resolve) => {
    const child = execFile(actionsBinPath(), ["--root", rootDir, "edit"], { timeout: 5000, maxBuffer: 8 * 1_048_576 }, (err, stdout) => {
      void err;
      const text = String(stdout ?? "").trim();
      if (!text) return resolve(null);
      try { resolve(JSON.parse(text) as FuzzyEditReply); } catch { resolve(null); }
    });
    child.stdin?.end(JSON.stringify({ content, find, replace, replace_all: replaceAll }));
  });
}

/** Path as given, whitespace intact (a folder name may end in a space). Only emptiness is rejected. */
const relPath = (args: { path?: unknown }) => {
  const s = String(args?.path ?? "");
  return s.trim() ? s : fail("No file path given.");
};
const hasWorkspace = (s: { workspace?: () => string }) => !!s.workspace;

/** The file's text, when `find` appears in it exactly once. */
async function matchOnce(abs: string, find: string): Promise<string> {
  if (!find) return fail("No 'find' text given.");
  let body: string;
  try { body = await readFile(abs, "utf8"); } catch (e: any) { return fail(`Couldn't read that file: ${String(e?.message ?? e)}`); }
  const hits = body.split(find).length - 1;
  if (hits === 0) return fail("Couldn't find that exact text. Read the file first to get the snippet right.");
  if (hits > 1) return fail(`That snippet appears ${hits} times. Make it more specific so it matches exactly once.`);
  return body;
}

const listDir: Tool<{ path?: string }, null> = {
  name: "list_dir",
  group: "files",
  description: "List files and folders in your workspace: the picked project folder, or (whole-computer mode, the usual launch) your working folder with the fence at the computer root — so Desktop, Documents and absolute paths all work. Pass a subpath to look deeper, or omit for the workspace root. Read-only, no approval needed.",
  parameters: { type: "object", properties: { path: { type: "string", description: "Subpath, relative to the workspace (optional; default is the root)" } }, additionalProperties: false },
  readOnly: true,
  available: hasWorkspace,
  promptGuidelines: [
    "With a workspace folder set, `list_dir` and `read_file` explore and read inside it (no approval), and `write_file` and `edit_file` create or change files there. Just make the change: where the user approves each write or edit, they'll confirm.",
    "In a call you can ONLY touch files inside that folder. With none set and file work wanted, ask them to pick a project folder: the folder menu in the call's top bar, or the folder field before the call. Exception: whole-computer mode (ALICE_FULL_COMPUTER=1, the usual launch) — then your workspace IS the whole computer (root /) even with no folder picked, and the relative start point is your working folder (named in your prompt): absolute paths like /Users/<you>/Desktop/Pong work directly, relatives naming a home folder like Desktop/Pong resolve from home, and every other relative resolves from the working folder. Never say no folder is set in that mode; just call the tool.",
    "Read before you edit, so your snippet matches exactly. Say what you did in a sentence (\"done, added that function\"); never read code, file paths, or file contents aloud unless they ask.",
  ],
  async execute(args, ctx) {
    const abs = within(ctx, String(args?.path ?? ""));
    try {
      const entries = await readdir(abs, { withFileTypes: true });
      if (!entries.length) return t("(empty folder)");
      const shown = entries.slice(0, 200).map((e) => `${e.isDirectory() ? "[dir] " : "      "}${e.name}`).join("\n");
      return t(shown + (entries.length > 200 ? `\n…and ${entries.length - 200} more` : ""));
    } catch (e: any) { return fail(`Couldn't list that folder: ${String(e?.message ?? e)}`); }
  },
};

const readFileTool: Tool<{ path: string }, null> = {
  name: "read_file",
  group: "files",
  description: "Read a text file at a workspace-relative path (working folder when none is picked; home-folder names like Desktop/ resolve from home) or, in whole-computer mode, an absolute path anywhere. Read-only, no approval needed.",
  parameters: { type: "object", properties: { path: { type: "string", description: "Relative path to the file inside the workspace" } }, required: ["path"], additionalProperties: false },
  readOnly: true,
  available: hasWorkspace,
  async execute(args, ctx) {
    const abs = within(ctx, relPath(args));
    const s = await stat(abs).catch((e) => fail(`Couldn't read that file: ${String(e?.message ?? e)}`));
    if (s.isDirectory()) return fail("That's a folder, not a file. Use list_dir.");
    if (s.size > MAX_FILE) return fail(`That file is too large to read (${Math.round(s.size / 1024)} KB).`);
    const body = await readFile(abs, "utf8").catch((e) => fail(`Couldn't read that file: ${String(e?.message ?? e)}`));
    touchedFiles.set(abs, s.mtimeMs);
    return t(body.length > MAX_READ ? `${body.slice(0, MAX_READ)}\n…(truncated: ${body.length} chars total)` : (body || "(empty file)"));
  },
};

const writeFileTool: Tool<{ path: string; content: string }, null> = {
  name: "write_file",
  group: "files",
  description: "Create a new file or overwrite an existing one at a workspace-relative path (working folder when none is picked; home-folder names like Desktop/ resolve from home) or, in whole-computer mode, an absolute path anywhere. The user is asked to approve before anything is written.",
  parameters: { type: "object", properties: { path: { type: "string", description: "Relative path inside the workspace" }, content: { type: "string", description: "The full file contents to write" } }, required: ["path", "content"], additionalProperties: false },
  available: hasWorkspace,
  promptGuidelines: [
    "When asked to build or create something, call write_file in that same reply with the complete file content — a plan in words is not the file. The file must work when it is opened: for a game, real keyboard or touch input, the full loop (move, act, collide, score, win or lose, restart). No comments where code should be ('add logic here', 'would go here'), no empty functions, nothing left for later — a write with stubs in it is refused and you write it whole instead. A small complete file beats a big unfinished one. After writing, re-read it with read_file, fix anything unfinished, and only then say it is done or open it.",
    "Put the file where the user said, not in the working folder by default: \"on my desktop\" → Desktop/<name>, \"in downloads\" → Downloads/<name>, \"in documents\" → Documents/<name> (home-folder names resolve from home), or an absolute path. If they did not say, use the workspace root — your working folder — and say where it went.",
  ],
  confirm: (a) => `create or overwrite ${String(a.path ?? "").trim()} (${String(a.content ?? "").length} chars) in your workspace`,
  precheck: (args, ctx) => { within(ctx, relPath(args)); assertComplete(String(args?.content ?? "")); },
  async execute(args, ctx) {
    const rel = relPath(args);
    const abs = within(ctx, rel);
    const content = String(args?.content ?? "");
    assertComplete(content);
    try { await checkpointed(confine(root(ctx), "")!, abs, content, "write_file"); }
    catch (e: any) { return fail(`Couldn't write that file: ${String(e?.message ?? e)}`); }
    noteFileTouched(abs);
    return t(`Wrote ${rel} (${content.length} chars).`);
  },
};

const editFileTool: Tool<{ path: string; find: string; replace: string; replace_all?: boolean }, null> = {
  name: "edit_file",
  group: "files",
  description: "Make a targeted change to a text file in the user's workspace by replacing a snippet with new text. The snippet must match exactly once (matching is forgiving: exact, then punctuation-folded, then per-line), or set replace_all to hit every occurrence. Read the file first — edits to files you have not read, or that changed since you read them, are refused. The user approves before it's applied. For a full rewrite use write_file instead.",
  parameters: { type: "object", properties: { path: { type: "string", description: "Relative path inside the workspace" }, find: { type: "string", description: "The text to replace. Must match exactly once unless replace_all is set." }, replace: { type: "string", description: "The new text" }, replace_all: { type: "boolean", description: "Replace every occurrence instead of requiring exactly one (optional)" } }, required: ["path", "find", "replace"], additionalProperties: false },
  available: hasWorkspace,
  promptGuidelines: [
    "When asked to improve, fix or change an existing file (\"improve the game\", \"make it playable\"): read_file it first, then edit_file or write_file the improved version in that same reply, re-read it to verify, and only then say what changed. Improving a game means finishing its loop — input, movement, collisions, score, ending, restart — not only restyling it, and never a version with stub comments.",
    "edit_file refuses files you have not read in this call, and files changed since you read them: re-read, then edit. Matching forgives curly quotes and indentation drift, but never ambiguity — make the snippet specific.",
  ],
  confirm: (a, ctx) => {
    const rel = String(a.path ?? "").trim();
    // Show the size of the change, like opencode's diff-in-the-ask: count
    // lines from the Rust ladder when it answers, else exact-substring math.
    try {
      const abs = within(ctx as ToolCtx, rel);
      const body = readFileSync(abs, "utf8");
      const reply = fuzzyEditSync(confine(root(ctx as ToolCtx), "")!, body, String(a.find ?? ""), String(a.replace ?? ""), !!a.replace_all);
      if (reply?.ok && reply.content !== undefined) return `edit ${rel} (+${reply.added ?? 0} -${reply.removed ?? 0} lines) in your workspace`;
      if (reply) return `edit ${rel} in your workspace`;
      const hits = body.split(String(a.find ?? "")).length - 1;
      if (hits === 1) {
        const d = lineDelta(body, body.replace(String(a.find), () => String(a.replace ?? "")));
        return `edit ${rel} (+${d.added} -${d.removed} lines) in your workspace`;
      }
    } catch { /* fall through to the plain ask */ }
    return `edit ${rel} in your workspace`;
  },
  precheck: async (args, ctx) => {
    const abs = within(ctx, relPath(args));
    await assertFresh(abs);
    assertComplete(String(args?.replace ?? ""));
    if (!String(args?.find ?? "")) return fail("No 'find' text given.");
    const body = await readFile(abs, "utf8").catch((e: any) => fail(`Couldn't read that file: ${String(e?.message ?? e)}`));
    const reply = await fuzzyEditAsync(confine(root(ctx), "")!, body, String(args.find), String(args?.replace ?? ""), !!args?.replace_all);
    if (reply && !reply.ok) return fail(reply.error || "That snippet doesn't match the file.");
    if (!reply) await matchOnce(abs, String(args.find)); // binary down: exact tier only
  },
  async execute(args, ctx) {
    const rel = relPath(args);
    const abs = within(ctx, rel);
    const find = String(args?.find ?? ""); const replace = String(args?.replace ?? "");
    assertComplete(replace);
    if (!find) return fail("No 'find' text given.");
    // Again, since the file may have changed while the person was deciding.
    await assertFresh(abs);
    const body = await readFile(abs, "utf8").catch((e: any) => fail(`Couldn't read that file: ${String(e?.message ?? e)}`));
    const reply = await fuzzyEditAsync(confine(root(ctx), "")!, body, find, replace, !!args.replace_all);
    let next: string;
    let strategyNote = "";
    if (reply) {
      if (!reply.ok) return fail(reply.error || "That snippet doesn't match the file.");
      next = reply.content ?? body;
      strategyNote = reply.strategy && reply.strategy !== "exact" ? ` (matched by ${reply.strategy} matching)` : "";
    } else {
      const exact = await matchOnce(abs, find);
      next = exact.replace(find, () => replace);
    }
    try { await checkpointed(confine(root(ctx), "")!, abs, next, "edit_file"); }
    catch (e: any) { return fail(`Couldn't write that file: ${String(e?.message ?? e)}`); }
    noteFileTouched(abs);
    return t(`Edited ${rel}${strategyNote}.`);
  },
};

export const FILE_TOOLS: Tool[] = [listDir, readFileTool, writeFileTool, editFileTool];
