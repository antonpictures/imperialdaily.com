// Deeper memory work that must never sit in the reply path. After a turn has
// been spoken, this queue drains only while the app is idle: it reads the turns
// that just landed and writes durable facts to plain files. A failed or slow
// completion costs the conversation nothing.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { DATA_DIR, appendFacts, chatExists, compactFacts, durableFact, latestSeqs, listChats, recentTurns, type Fact } from "@companion/db";
import { streamProvider } from "@companion/harness";
import { collectTurn } from "../turn.js";
import { resolveLive } from "../providers.js";
import { log } from "../log.js";
import { rememberedName } from "./notes.js";

const FILE = resolve(DATA_DIR, "memory", "consolidated.json");
/** Tests drive their own turns; a background pass there only steals their clock. */
const TESTING = !!process.env.VITEST;
let active = 0;
let timer: ReturnType<typeof setTimeout> | null = null;
let draining = false;

const watermarks = (): Record<string, number> => {
  try { return JSON.parse(readFileSync(FILE, "utf8")) as Record<string, number>; } catch { return {}; }
};

export function turnStarted(): void { active++; }
export function turnEnded(): void {
  active = Math.max(0, active - 1);
  if (TESTING || active || timer || draining) return;
  timer = setTimeout(() => { timer = null; void drain(); }, 2000);
  timer.unref?.();
}

/** Deterministic extraction, also the fallback when no model is configured. */
export function quickFacts(lines: string[], chatId: string): Fact[] {
  const out: Fact[] = [];
  for (const line of lines) {
    // A name is only what they say of themselves, in so many words. "I am …"
    // is not a name: TV narration and ordinary sentences ("I am sorry") were
    // saved as the owner's name that way.
    const name = line.match(/\b(?:my name is|call me)\s+([A-Z][\w'-]{1,30})/);
    if (name) out.push({ kind: "person", text: `The user's name is ${name[1]}.`, chatId });
    // An age is the owner's only when they say it of themselves. "Alva is 22
    // years old" used to be stored as "The user is 22 years old."
    const age = line.match(/\b(?:i(?:'m| am)|my age is|i just turned)\s+(\d{1,3})\b/i);
    if (age) out.push({ kind: "person", text: `The user is ${age[1]} years old.`, chatId });
    const like = line.match(/\b(?:i (?:really )?(?:like|love|prefer|enjoy|hate)\s+[^.!?]{3,90})/i);
    if (like) out.push({ kind: "preference", text: like[0]!.trim() + ".", chatId });
    const remember = line.match(/\bremember (?:that\s+)?([^.!?]{5,100})/i);
    if (remember) out.push({ kind: "fact", text: remember[1]!.trim() + ".", chatId });
  }
  return out;
}

async function deeperFacts(lines: string[], chatId: string): Promise<Fact[]> {
  let live;
  try { live = resolveLive(); } catch { return quickFacts(lines, chatId); }
  if (!live.model || (!live.apiKey && !live.provider.keyless)) return quickFacts(lines, chatId);
  try {
    const messages = [
      { role: "system" as const, text: "You consolidate a person's memories for one computer. From the transcript, return ONLY durable facts about the human owner and the people they name, one per line, as `kind|text` where kind is person, event, preference or fact. People, relationships, ages, dates, commitments and preferences matter. Do not store things/objects as memories, and never turn a verb phrase into a person: a person entry must start with a real name or 'The user'. Background chatter, screen descriptions nobody asked about, and guesses do not. Never invent. Empty output is fine." },
      { role: "user" as const, text: lines.join("\n").slice(0, 6000) },
    ];
    const turn = await collectTurn(streamProvider(live.provider, live.apiKey ?? undefined, { model: live.model, messages, tools: [], maxTokens: 256 }, new AbortController().signal), () => {});
    const parsed = (turn.text ?? "").split("\n").flatMap((line) => {
      const m = line.match(/^\s*(person|event|preference|fact)\s*\|\s*(.+?)\s*$/i);
      const fact = m ? { kind: m[1]!.toLowerCase() as Fact["kind"], text: m[2]!.trim(), chatId } : null;
      return fact && durableFact(fact) ? [fact] : [];
    });
    return parsed.length ? parsed : quickFacts(lines, chatId);
  } catch (e) {
    log.warn("memory", "background consolidation failed, using the local extractor:", String((e as Error)?.stack ?? e));
    return quickFacts(lines, chatId);
  }
}

async function drain(): Promise<void> {
  if (draining || active) return;
  draining = true;
  try {
    compactFacts(); // drop fragments and clock readings kept by earlier passes
    const seen = watermarks();
    // Facts already in Settings → Memory belong in the same searchable file.
    const seed: Fact[] = [];
    const name = rememberedName();
    if (name) seed.push({ kind: "person", text: `The user's name is ${name}.` });
    if (seed.length) appendFacts(seed);
    let touched = false;
    for (const chat of listChats()) {
      const turns = recentTurns(chat.id, seen[chat.id] ?? 0);
      if (!turns.length) continue;
      touched = true;
      // Only what the person said is evidence. Her own answers were folded in
      // too, so her mistakes became facts about the world ("Alva is 6").
      const said = turns.filter((t) => t.role === "user");
      const facts = said.length ? await deeperFacts(said.map((t) => `user: ${t.text}`), chat.id) : [];
      // A conversation deleted while we read it contributes nothing; its purge
      // has already removed anything earlier passes wrote.
      if (!chatExists(chat.id)) continue;
      if (facts.length) appendFacts(facts);
      seen[chat.id] = turns.at(-1)!.seq;
    }
    if (touched) {
      mkdirSync(resolve(DATA_DIR, "memory"), { recursive: true });
      // Re-read what's on disk: a conversation deleted mid-pass had its
      // watermark removed; don't restore it. Keep other chats' updates.
      const disk = watermarks();
      const live = new Set(listChats().map((c) => c.id));
      for (const [k, v] of Object.entries(seen)) if (live.has(k)) disk[k] = v;
      for (const k of Object.keys(disk)) if (!live.has(k)) delete disk[k];
      writeFileSync(FILE, JSON.stringify(disk), "utf8");
    }
  } catch (e) {
    log.warn("memory", "consolidation pass failed:", String((e as Error)?.message ?? e));
  } finally { draining = false; }
}

/** Catch up on turns stored while the app was off, once, when the agent starts. */
export function startConsolidator(): void {
  if (TESTING || active || timer || draining) return;
  timer = setTimeout(() => { timer = null; void drain(); }, 5000);
  timer.unref?.();
}

/** Pin every chat's watermark to its newest stored turn. A memory reset calls
 *  this first: the chats stay, so without it the next idle pass would re-learn
 *  from them and write back exactly what was just forgotten. Only turns after
 *  this point are consolidated. */
export function sealConsolidation(): void {
  mkdirSync(resolve(DATA_DIR, "memory"), { recursive: true });
  writeFileSync(FILE, JSON.stringify(latestSeqs()), "utf8");
}

