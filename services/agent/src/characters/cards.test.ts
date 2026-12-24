import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { bundledCharactersDir, characterCards } from "./catalog.ts";

// Every bundled character card keeps the same slim, editable shape: ordered
// frontmatter, four fixed headings, and no shared boilerplate (the runtime
// injects cast/host rules itself). Personalities stay easy to set without
// loading a lot of context.
const KEY_ORDER = [
  "id", "name", "aliases", "description", "desk", "voice", "ttsVoice", "ttsEngine",
  "brainProvider", "brainModel", "agentModel", "credit", "greeting", "portrait", "portraits", "thinkingPortrait",
  "folder", "tools",
];
const HEADINGS = ["## Who", "## Personality", "## Background", "## On the call"];
const REQUIRED = ["id", "name", "description", "desk", "voice", "ttsVoice", "greeting"];
const MAX_BYTES = 1700;

describe("bundled character cards", () => {
  const dir = bundledCharactersDir();

  it("all share one canonical slim format", () => {
    // Key-backed host characters are derived in memory, not card files.
    const cards = characterCards().filter((c) => !c.derived);
    expect(cards.length).toBe(10);
    for (const c of cards) {
      const raw = readFileSync(join(dir, c.id, "CHARACTER.md"), "utf8");
      const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw)?.[1] ?? "";
      const keys = [...fm.matchAll(/^([A-Za-z][A-Za-z0-9]*):/gm)].map((m) => m[1]!);
      for (const req of REQUIRED) expect(keys, c.id).toContain(req);
      const positions = keys.map((k) => KEY_ORDER.indexOf(k));
      expect(positions.every((p) => p >= 0), `${c.id} has an unknown frontmatter key`).toBe(true);
      expect(positions, `${c.id} frontmatter key order`).toEqual([...positions].sort((a, b) => a - b));
      expect([...new Set(keys)], c.id).toEqual(keys);
      const headings = raw.split(/\r?\n/).filter((l) => l.startsWith("## "));
      expect(headings, c.id).toEqual(HEADINGS);
      expect(Buffer.byteLength(raw), `${c.id} card too big`).toBeLessThanOrEqual(MAX_BYTES);
      expect(c.body.length, c.id).toBeGreaterThan(40);
    }
  });

  it("does not repeat shared cast/host boilerplate in card bodies", () => {
    for (const c of characterCards()) {
      expect(c.body, c.id).not.toContain("bring_character");
      expect(c.body, c.id).not.toContain("The cast on this call");
      expect(c.body, c.id).not.toContain("never as Alice, the host");
    }
  });

  it("Radius carries his filmmaker bio and credits", () => {
    const radius = characterCards().find((c) => c.id === "radius")!;
    expect(radius.body).toContain("Anton Pictures");
    expect(radius.body).toContain("Dracula (2009)");
    expect(radius.body).toContain("K-19: The Widowmaker (2002)");
    expect(radius.body).toContain("Film Directing Art");
  });
});
