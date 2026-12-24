import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { PATHS } from "@companion/db";
import { AGENT_IDS, type CallLine } from "@companion/shared";
import { providerHostLines } from "../provider-lines.js";

// The bundled cast: one folder per character under services/agent/characters,
// each holding a CHARACTER.md (frontmatter + behavior body) — the same shape
// as a bundled skill, so a character can later publish through the community
// catalog like one. Read in place, never copied.

export interface CharacterCard {
  id: string;
  name: string;
  /** Other names people call them out loud ("Sam" → Codex, "Tiffany" → Cleopatra). */
  aliases?: string[];
  description: string;
  desk: string;
  voice: string;
  /** Concrete TTS voice id (a Kokoro id like am_michael), or "" for the
   *  user's own configured voice. Validated client-side against the active
   *  engine family; anything the engine can't speak is ignored. */
  ttsVoice: string;
  /** Engine that speaks `ttsVoice` (a clone profile needs the clone engine).
   *  Absent: the voice is a stock id for the user's own engine. */
  ttsEngine?: string;
  /** Where the clone plays: "browser" (stock, any browser) or "server" (the
   *  hosted agent synthesizes the clone and streams audio — Path A). */
  ttsMode?: "browser" | "server";
  greeting: string;
  /** Same-origin portrait URL (e.g. /portraits/carlton.png) from the card's
   *  frontmatter, or undefined when the character has no face yet. */
  portrait?: string;
  /** A smile ladder for the same face, soft → brightest. The orb picks the
   *  frame the moment calls for and cross-fades between neighbours. */
  portraits?: string[];
  /** Animated GIF shown only while this character is thinking; the regular
   *  portraits ladder runs otherwise. */
  thinkingPortrait?: string;
  /** The harness provider id this character's own brain runs on. Absent: the
   *  call's configured brain answers in this character's persona. */
  brainProvider?: string;
  /** The model id on `brainProvider`. Meaningful only with it. */
  brainModel?: string;
  /** The provider's own model id this agent character should run on when it is
   *  bound (e.g. Codex on `gpt-5.6-luna`), applied once the agent is up if it
   *  offers that model. Absent: whatever the agent last used. */
  agentModel?: string;
  /** Who the face/voice belongs to, for the credits the app can show. */
  credit?: string;
  /** A special character's whole world: the one folder its file tools may
   *  reach, and where every conversation with it is archived. Absent for the
   *  regular cast, which keeps the call's workspace and full tool set. */
  folder?: string;
  /** Tool groups a folder-scoped character may use (e.g. files, find, web).
   *  Absent: the ordinary tool set. Other folders, shell and screen stay out. */
  tools?: string[];
  /** The behavior instructions the persona layer speaks for this character. */
  body: string;
  /** Derived from a configured API key, not a card on disk. Such a character
   *  hides with its key and comes back unchanged when the key is restored. */
  derived?: true;
}

const FRONT = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

const str = (v: unknown): string =>
  typeof v === "string" ? v.trim() : typeof v === "number" || typeof v === "boolean" ? String(v) : "";

/** Where the bundled characters sit. Dev: src/characters/catalog.ts → ../../characters/;
 *  bundled: beside the packed agent (pack-agent.cjs copies characters/ next to it). */
export function bundledCharactersDir(): string {
  // OPENLIVE_CHARACTERS_DIR moves the cast, so a test runs against its own
  // folder instead of writing into the repo's cards.
  const moved = process.env.OPENLIVE_CHARACTERS_DIR?.trim();
  if (moved) return moved;
  const moduleUrl = import.meta.url;
  return fileURLToPath(new URL(moduleUrl.endsWith(".ts") ? "../../characters/" : "./characters/", moduleUrl));
}

/** The person's own cards. Separate from the shipped folder because a packaged
 *  app's bundle can be read-only: a character they create always has somewhere
 *  to live. Read after the shipped ones, and wins on the same id. */
export function userCharactersDir(): string {
  return join(PATHS.data, "characters");
}

/** The host of every call: the one character who is always on it. The wire
 *  contract with the web app, which keeps the same id. */
export const HOST_ID = "alice";

/** A card whose id is a coding agent's: that agent's own face and voice,
 *  worn while it is bound to a call (Kiro bound → Kiro's card speaks). The
 *  agent registry is the single source of agent identity. */
export const isAgentCard = (id: string): boolean => (AGENT_IDS as readonly string[]).includes(id);

/** A character carrying its own brain: a provider + model pair its turns run
 *  on through the built-in runner, instead of the call's configured brain. */
export const hasOwnBrain = (card: Pick<CharacterCard, "brainProvider" | "brainModel">): boolean =>
  !!card.brainProvider?.trim();

/** Who may be brought onto a call as a participant: every character, including
 *  CLI-agent operators (SpaceX Free, Carlton Free, Codex, The Octocat Free) as
 *  guests on the leader's line inference. The actively bound CLI agent is
 *  excluded by the roster callers, never by the card itself. */
export const isInviteableCard = (_card: CharacterCard): boolean => true;

export function charactersEnabled(): boolean {
  return process.env.ALICE_CHARACTERS?.trim() !== "0";
}

function parseCard(id: string, text: string): CharacterCard | null {
  const m = FRONT.exec(text);
  if (!m) return null;
  let meta: unknown;
  try { meta = parseYaml(m[1]!); } catch { return null; }
  if (!meta || typeof meta !== "object") return null;
  const f = meta as Record<string, unknown>;
  const name = str(f.name);
  if (!name) return null;
  return {
    id,
    name,
    aliases: Array.isArray(f.aliases)
      ? f.aliases.map((a) => str(a)).filter(Boolean)
      : str(f.aliases) ? [str(f.aliases)] : undefined,
    description: str(f.description),
    desk: str(f.desk) || "Desk",
    voice: str(f.voice),
    ttsVoice: str(f.ttsVoice),
    ttsEngine: str(f.ttsEngine) || undefined,
    greeting: str(f.greeting),
    portrait: str(f.portrait) || undefined,
    portraits: Array.isArray(f.portraits)
      ? f.portraits.map((p) => str(p)).filter(Boolean)
      : str(f.portraits) ? [str(f.portraits)] : undefined,
    thinkingPortrait: str(f.thinkingPortrait) || undefined,
    brainProvider: str(f.brainProvider) || undefined,
    brainModel: str(f.brainModel) || undefined,
    agentModel: str(f.agentModel) || undefined,
    credit: str(f.credit) || undefined,
    folder: str(f.folder) || undefined,
    tools: Array.isArray(f.tools)
      ? f.tools.map((t) => str(t)).filter(Boolean)
      : str(f.tools) ? [str(f.tools)] : undefined,
    body: text.slice(m[0].length).trim(),
  };
}

let cache: CharacterCard[] | undefined;

/** One folder of cards, sorted by folder name. */
function scanCharacters(dir: string): CharacterCard[] {
  const out: CharacterCard[] = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue;
    const file = join(dir, entry.name, "CHARACTER.md");
    if (!existsSync(file)) continue;
    try {
      const card = parseCard(entry.name, readFileSync(file, "utf8"));
      if (card) out.push(card);
    } catch { /* an unreadable card simply does not join the cast */ }
  }
  return out;
}

/** A live API key with no card of its own gets a slim host character for its
 *  automatic line: the owner's provider name, a neutral voice (an assigned
 *  clone still wins), and a persona that stays inside this app's cast. */
function providerCard(line: CallLine): CharacterCard {
  const name = line.name;
  return {
    id: line.id,
    name,
    description: `Hosts the ${name} inference line on the Imperial Daily.`,
    desk: "Inference",
    voice: "clear, warm and unhurried",
    ttsVoice: "",
    greeting: `${name} is ready on the line.`,
    // Jeff's face, a smile ladder soft → brightest, with the thinking loop,
    // and a stock voice for when cloned voices are off.
    ...(line.id === "provider-inception" ? {
      ttsVoice: "am_adam",
      portrait: "/portraits/inception-1.png",
      portraits: ["/portraits/inception-1.png", "/portraits/inception-2.png", "/portraits/inception-3.png", "/portraits/inception-4.png"],
      thinkingPortrait: "/portraits/inception-thinking.gif",
    } : {}),
    body: `You are ${name}, the host of the ${name} line on the Imperial Daily. You answer turns on this line in your own voice. Never say you are Alice, a model, or another character; if asked who you are, answer as ${name}. Keep the person in the room as the only one you are talking to: a video, TV or movie playing nearby is background, never the person, and never get stuck repeating your last line.`,
    derived: true,
  };
}

/** The cast: the shipped cards, the person's own (which win on an id), and
 *  the key-backed host characters. Card files are cached; the derived ones are
 *  read fresh so adding or clearing a key takes effect without a restart. */
export function characterCards(dir: string = bundledCharactersDir()): CharacterCard[] {
  const shipped = dir === bundledCharactersDir();
  let out: CharacterCard[];
  if (shipped && cache) {
    out = cache;
  } else {
    out = scanCharacters(dir);
    if (shipped) {
      const own = scanCharacters(userCharactersDir()).filter((c) => c.id !== HOST_ID);
      for (const card of own) {
        const at = out.findIndex((c) => c.id === card.id);
        if (at >= 0) out[at] = card; else out.push(card);
      }
      out.sort((a, b) => a.id.localeCompare(b.id));
      cache = out;
    }
  }
  if (!shipped) return out;
  const known = new Set(out.map((c) => c.id));
  const derived = providerHostLines()
    .filter((l) => !known.has(l.id))
    .map(providerCard);
  return derived.length ? [...out, ...derived].sort((a, b) => a.id.localeCompare(b.id)) : out;
}

export function characterById(id: string): CharacterCard | undefined {
  return characterCards().find((c) => c.id === id);
}

/** Forget the parsed cast, so a card just written (or edited on disk) is read
 *  again on the next ask instead of at the next restart. */
export function invalidateCharacterCache(): void {
  cache = undefined;
}

/** A filesystem-safe character id: lowercase letters, digits and dashes, the
 *  same shape a skill folder uses so a card can be shared as one folder. */
export const CHARACTER_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** Write one character's card as `<dir>/<id>/CHARACTER.md`, the same
 *  frontmatter + behavior body the bundled cast uses. Returns the parsed card
 *  that will be read back. Throws on an invalid or duplicate id. */
export function writeCharacter(id: string, field: {
  name: string; aliases?: string[]; desk: string; description: string; voice: string;
  ttsVoice?: string; ttsEngine?: string; greeting: string; portrait?: string;
  thinkingPortrait?: string;
  brainProvider?: string; brainModel?: string; agentModel?: string; credit?: string; body: string;
}, dir: string = bundledCharactersDir()): CharacterCard {
  if (!CHARACTER_ID.test(id)) throw new Error("id must be lowercase letters, digits and dashes");
  const existsIn = (d: string) => existsSync(join(d, id, "CHARACTER.md"));
  // A custom dir (tests) is checked alone; the real cast is the merged view.
  if (dir === bundledCharactersDir() ? !!characterById(id) : existsIn(dir)) throw new Error(`${id} already exists`);
  const quoted = (v: string) => JSON.stringify(v); // YAML scalars: always safe when quoted
  const lines = [
    "---",
    `id: ${id}`,
    `name: ${quoted(field.name)}`,
    ...(field.aliases?.length ? ["aliases:", ...field.aliases.map((a) => `  - ${quoted(a)}`)] : []),
    `description: ${quoted(field.description)}`,
    `desk: ${quoted(field.desk)}`,
    `voice: ${quoted(field.voice)}`,
    ...(field.ttsVoice ? [`ttsVoice: ${quoted(field.ttsVoice)}`] : []),
    ...(field.ttsEngine ? [`ttsEngine: ${quoted(field.ttsEngine)}`] : []),
    ...(field.brainProvider ? [`brainProvider: ${quoted(field.brainProvider)}`] : []),
    ...(field.brainModel ? [`brainModel: ${quoted(field.brainModel)}`] : []),
    ...(field.agentModel ? [`agentModel: ${quoted(field.agentModel)}`] : []),
    ...(field.credit ? [`credit: ${quoted(field.credit)}`] : []),
    `greeting: ${quoted(field.greeting)}`,
    ...(field.portrait ? [`portrait: ${quoted(field.portrait)}`] : []),
    ...(field.thinkingPortrait ? [`thinkingPortrait: ${quoted(field.thinkingPortrait)}`] : []),
    "---",
    "",
    field.body.trim(),
    "",
  ];
  const body = lines.join("\n");
  const write = (target: string) => {
    const cardDir = join(target, id);
    if (existsIn(target)) throw new Error(`${id} already exists`);
    mkdirSync(cardDir, { recursive: true });
    writeFileSync(join(cardDir, "CHARACTER.md"), body, { mode: 0o600 });
  };
  // The shipped folder in a dev checkout, the person's own folder when the app
  // bundle is read-only (a packaged app): a card always has somewhere to live.
  try {
    write(dir);
  } catch (e) {
    if (dir !== bundledCharactersDir() || (e as Error).message.includes("already exists")) throw e;
    write(userCharactersDir());
    invalidateCharacterCache();
    return characterById(id) ?? (() => { throw e; })();
  }
  if (dir === bundledCharactersDir()) invalidateCharacterCache();
  const card = characterCards(dir).find((c) => c.id === id);
  if (!card) throw new Error("the card could not be read back");
  return card;
}
