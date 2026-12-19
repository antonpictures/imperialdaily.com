import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { LOCAL_OWNER, PATHS } from "@companion/db";

// The owner's work journal: one bounded, attributed list of the documents and
// files the cast has made, shared by every line and every character. One
// person works with many characters on many lines; this is what lets any of
// them — and the character who did the job on another line — remember it.
//
// Kept per owner beside their files, newest last, pruned to a small prompt
// block so it never crowds the system prompt.

/** Entries kept on disk. */
export const WORKLOG_MAX = 25;
/** Characters of prompt block the entries may take. */
export const WORKLOG_BUDGET_CHARS = 1200;
/** One entry's title, before render. */
export const WORKLOG_TITLE_CHARS = 100;

export interface WorkEntry {
  at: string;
  whoId: string;
  who: string;
  title: string;
  /** Short label of the artifact: PDF, MD, HTML, TXT, … */
  kind: string;
  line?: string;
}

const ownerSlug = (owner: string): string => owner.replace(/[/\\\0]+/g, "-").slice(0, 120) || "owner";

/** The journal file for an owner (the machine owner keeps the plain name). */
export const workLogPath = (owner: string = LOCAL_OWNER): string =>
  resolve(PATHS.data, "work-log", owner === LOCAL_OWNER ? "owner.json" : `${ownerSlug(owner)}.json`);

const clean = (s: unknown, max: number): string =>
  typeof s === "string" ? s.replace(/[\s\u0000-\u001f]+/g, " ").trim().slice(0, max) : "";

function isEntry(v: unknown): v is WorkEntry {
  const e = v as Partial<WorkEntry> | null;
  return !!e && typeof e === "object" && typeof e.at === "string" && typeof e.whoId === "string"
    && typeof e.who === "string" && typeof e.title === "string" && typeof e.kind === "string";
}

export function readWorkLog(owner: string = LOCAL_OWNER): WorkEntry[] {
  try {
    const path = workLogPath(owner);
    if (!existsSync(path)) return [];
    const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return Array.isArray(raw) ? raw.filter(isEntry) : [];
  } catch { return []; }
}

const sameEntry = (a: WorkEntry, b: WorkEntry): boolean =>
  a.whoId === b.whoId && a.title === b.title && a.kind === b.kind && (a.line ?? "") === (b.line ?? "");

/** Add one completed piece of work. Returns false when there is nothing to
 *  record or it repeats the newest entry (the same artifact remade). */
export function appendWork(input: Omit<WorkEntry, "at"> & { at?: string }, owner: string = LOCAL_OWNER): boolean {
  const title = clean(input.title, WORKLOG_TITLE_CHARS);
  const who = clean(input.who, WORKLOG_TITLE_CHARS);
  const kind = clean(input.kind, 12).toUpperCase();
  const line = clean(input.line, WORKLOG_TITLE_CHARS);
  if (!title || !who || !kind || !clean(input.whoId, 80)) return false;
  const entry: WorkEntry = {
    at: typeof input.at === "string" && input.at ? input.at : new Date().toISOString(),
    whoId: clean(input.whoId, 80),
    who,
    title,
    kind,
    ...(line ? { line } : {}),
  };
  const entries = readWorkLog(owner);
  if (entries.length && sameEntry(entries[entries.length - 1]!, entry)) return false;
  entries.push(entry);
  const capped = entries.slice(-WORKLOG_MAX);
  try {
    const path = workLogPath(owner);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, JSON.stringify(capped, null, 2) + "\n", { mode: 0o600 });
    return true;
  } catch { return false; }
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "Dec 19" for an ISO timestamp, or "" when unreadable. */
export function workDate(at: string): string {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return "";
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

/** One rendered journal line, without the leading "- ". */
export function workLine(e: WorkEntry): string {
  const date = workDate(e.at);
  const where = e.line ? ` on the ${e.line} line` : "";
  return `${date ? `${date} · ` : ""}${e.who} made "${e.title}" (${e.kind})${where}`;
}

/** The prompt block: newest entries that fit the budget, oldest first. Empty
 *  when nothing has been made yet, so an untouched call stays byte-identical. */
export function workLogBlock(owner: string = LOCAL_OWNER): string {
  const entries = readWorkLog(owner);
  if (!entries.length) return "";
  const kept: string[] = [];
  let used = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    const line = `- ${workLine(entries[i]!)}`;
    const cost = line.length + 1;
    if (used + cost > WORKLOG_BUDGET_CHARS) break;
    used += cost;
    kept.unshift(line);
  }
  if (!kept.length) return "";
  return `\n\n---\nWork done lately on any line — each entry is attributed to whoever did it; never claim a colleague's work as your own:\n${kept.join("\n")}`;
}
