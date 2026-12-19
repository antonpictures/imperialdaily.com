import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bundledCharactersDir, characterById, userCharactersDir } from "./catalog.js";

// A character's own memory: the calls they have already had, kept in a plain
// Markdown file beside their card. That is what makes them continuous rather
// than a voice the user re-meets every time — the same body, remembering.
//
// Small on purpose: a few hundred characters read into their prompt, a cap on
// how many lines are kept, and the newest last so a cap drops the oldest.

/** Characters of memory handed to the prompt. */
export const MEMORY_CHARS = 1200;
/** Lines kept on disk; older ones fall off the top. */
export const MEMORY_LINES = 60;

/** Where this character's card lives: the shipped folder, else the person's. */
const dirOf = (id: string): string => {
  const shipped = join(bundledCharactersDir(), id);
  return existsSync(shipped) ? shipped : join(userCharactersDir(), id);
};
const fileOf = (id: string): string => join(dirOf(id), "MEMORY.md");

/** Everything this character remembers, as prompt text ("" when nothing yet). */
export function readCharacterMemory(id: string): string {
  const file = fileOf(id);
  if (!existsSync(file)) return "";
  let text: string;
  try { text = readFileSync(file, "utf8"); } catch { return ""; }
  const lines = text.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("- "));
  if (!lines.length) return "";
  // Newest last: keep the tail that fits.
  const kept: string[] = [];
  let used = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const cost = lines[i]!.length + 1;
    if (used + cost > MEMORY_CHARS) break;
    used += cost;
    kept.unshift(lines[i]!);
  }
  return kept.join("\n");
}

/** Add one line to this character's memory. Returns false when there is
 *  nothing to add (blank, duplicate of the newest line) or no card folder. */
export function appendCharacterMemory(id: string, text: string): boolean {
  const line = "- " + text.replace(/\s+/g, " ").trim().slice(0, 240);
  if (line.length <= 3) return false;
  // Card ids are folder names; refuse anything that could walk out of the cards dir.
  if (!/^[a-z0-9][a-z0-9-]*$/i.test(id)) return false;
  const dir = dirOf(id);
  // A known card without a folder of its own (a derived provider line like
  // Jeff's Inception) keeps memory under the user's characters dir; an id
  // nobody has a card for still writes nothing.
  if (!existsSync(dir) && !characterById(id)) return false;
  const existing = existsSync(fileOf(id)) ? readFileSync(fileOf(id), "utf8") : "";
  const lines = existing.split("\n").filter((l) => l.trim());
  if (lines[lines.length - 1] === line) return false; // said twice in a row
  lines.push(line);
  const capped = lines.slice(-MEMORY_LINES);
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(fileOf(id), `# ${id} — memory\n\n${capped.join("\n")}\n`, { mode: 0o600 });
    return true;
  } catch { return false; }
}
