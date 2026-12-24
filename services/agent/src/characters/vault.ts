// A folder-scoped character (the Nelson Mandela card): its whole world is one
// folder on disk, plus whatever tools its card allows (files + web). This
// module is the single place that reads the card's `folder` / `tools` and
// writes every exchange with that character into the folder's archive.
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { characterById } from "./catalog.js";

/** The confined folder a speaker's card declares, or null for the regular cast. */
export function folderFor(speakerId?: string | null): string | null {
  if (!speakerId) return null;
  const dir = characterById(speakerId)?.folder?.trim();
  return dir || null;
}

/** The tool groups a folder-scoped speaker may use; null means the usual set. */
export function allowedGroupsFor(speakerId?: string | null): readonly string[] | null {
  if (!speakerId) return null;
  const card = characterById(speakerId);
  if (!card?.folder?.trim()) return null;
  const tools = (card.tools ?? []).map((t) => t.trim()).filter(Boolean);
  return tools.length ? tools : ["files", "find", "web"];
}

const pad = (n: number) => String(n).padStart(2, "0");
const safeId = (s: string) => s.replace(/[^a-zA-Z0-9_-]/g, "") || "chat";

function readJson<T>(file: string, fallback: T): T {
  try { return JSON.parse(readFileSync(file, "utf8")) as T; } catch { return fallback; }
}

export interface VaultExchange {
  chatId: string;
  speakerId: string;
  speakerName: string;
  ownerId: string;
  ownerName: string;
  userText: string;
  assistantText: string;
  at?: string;
}

/** Append one user+assistant exchange to `<folder>/interviews/YYYY/MM/<chat>.jsonl`
 *  and keep its meta file current. Best-effort: never throws into a live turn. */
export function mirrorExchange(folder: string, ex: VaultExchange): void {
  try {
    const at = ex.at ?? new Date().toISOString();
    const d = new Date(at);
    const dir = join(folder, "interviews", String(d.getUTCFullYear()), pad(d.getUTCMonth() + 1));
    mkdirSync(dir, { recursive: true });
    const id = safeId(ex.chatId);
    const jsonl = join(dir, `${id}.jsonl`);
    const metaFile = join(dir, `${id}.meta.json`);
    const lines: string[] = [];
    if (ex.userText.trim()) lines.push(JSON.stringify({ chatId: ex.chatId, speaker: ex.speakerId, speakerName: ex.speakerName, role: "user", who: ex.ownerName, owner: ex.ownerId, text: ex.userText.trim(), ts: at }));
    if (ex.assistantText.trim()) lines.push(JSON.stringify({ chatId: ex.chatId, speaker: ex.speakerId, speakerName: ex.speakerName, role: "assistant", who: ex.speakerName, text: ex.assistantText.trim(), ts: at }));
    if (lines.length) appendFileSync(jsonl, lines.join("\n") + "\n", "utf8");
    const prev = readJson<{ count?: number; createdAt?: string }>(metaFile, {});
    writeFileSync(metaFile, JSON.stringify({
      chatId: ex.chatId,
      speaker: ex.speakerId,
      speakerName: ex.speakerName,
      owner: ex.ownerId,
      ownerName: ex.ownerName,
      createdAt: prev.createdAt ?? at,
      updatedAt: at,
      messages: (prev.count ?? 0) + (ex.userText.trim() ? 1 : 0) + (ex.assistantText.trim() ? 1 : 0),
      count: (prev.count ?? 0) + (ex.userText.trim() ? 1 : 0) + (ex.assistantText.trim() ? 1 : 0),
    }, null, 2) + "\n");
  } catch { /* the archive is best-effort; the turn itself must not fail */ }
}

/** Every exchange in the shared archive, newest last, flattened into prompt
 *  memory. Reads the whole folder regardless of which process wrote it, so a
 *  visitor on the website and the owner at the desk share one memory. */
export function readVaultMemory(folder: string, maxChars = 4500, excludeChatId?: string): string {
  try {
    const entries: { ts: string; who: string; role: string; text: string }[] = [];
    const files: { file: string; mtime: number }[] = [];
    const walk = (dir: string) => {
      if (!existsSync(dir)) return;
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith(".jsonl") && !e.name.startsWith("_")) {
          try { files.push({ file: p, mtime: statSync(p).mtimeMs }); } catch { /* skip */ }
        }
      }
    };
    walk(join(folder, "interviews"));
    files.sort((a, b) => b.mtime - a.mtime);
    for (const { file } of files.slice(0, 12)) {
      let lines: string[];
      try { lines = readFileSync(file, "utf8").split("\n").filter(Boolean); } catch { continue; }
      for (const line of lines.slice(-60)) {
        let r: { chatId?: string; ts?: string; who?: string; ownerName?: string; role?: string; text?: string; speakerName?: string };
        try { r = JSON.parse(line); } catch { continue; }
        if (!r.text || !r.role) continue;
        if (excludeChatId && r.chatId === excludeChatId) continue;
        const text = String(r.text).replace(/\s+/g, " ").trim();
        if (!text || text.startsWith("[") || text.length < 2) continue;
        const who = String(r.role === "assistant" ? (r.speakerName || "Nelson") : (r.who || r.ownerName || "Witness"));
        entries.push({ ts: String(r.ts || ""), who, role: r.role, text: text.slice(0, 700) });
      }
    }
    // Also include any summary files the character wrote.
    const sumDir = join(folder, "summaries");
    let summaries = "";
    if (existsSync(sumDir)) {
      for (const f of readdirSync(sumDir).filter((n) => /\.(md|txt)$/i.test(n)).slice(0, 5)) {
        try { summaries += readFileSync(join(sumDir, f), "utf8").trim().slice(0, 1800) + "\n"; } catch { /* skip */ }
      }
    }
    const picked: string[] = [];
    let used = 0;
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i]!;
      const line = `- ${e.ts ? e.ts.slice(0, 16).replace("T", " ") + " · " : ""}${e.role === "user" ? e.who : "Nelson"}: ${e.text}`;
      if (used + line.length > maxChars) break;
      picked.push(line);
      used += line.length + 1;
    }
    picked.reverse();
    const body = [summaries.trim(), picked.join("\n")].filter(Boolean).join("\n\n");
    if (!body.trim()) return "";
    return `\n\n---\nSHARED ARCHIVE MEMORY — what other witnesses and the owner have already told you (from ${folder}). Use it naturally; never invent memories beyond it; ask a follow-up if it helps.\n${body}`;
  } catch { return ""; }
}

/** Ensure the folder's standard archive layout exists. Safe to call repeatedly. */
export function ensureVaultDirs(folder: string): void {
  try {
    for (const sub of ["dossiers", "interviews", "sources", "summaries"]) {
      const dir = join(folder, sub);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    }
  } catch { /* ignore */ }
}
