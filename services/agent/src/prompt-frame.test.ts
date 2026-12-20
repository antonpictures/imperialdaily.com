import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, expect, it } from "vitest";

// A fresh home, so the frame is graded against known notes instead of whatever
// is stored on this machine.
const dir = mkdtempSync(join(tmpdir(), "ol-frame-"));
process.env.OPENLIVE_HOME = dir;
const { updateMemory } = await import("@companion/db");
const { buildCompactLivePrompt, buildLivePrompt, computerFirstPerson, OWNER_FIRST_VISION, identityLine } = await import("./prompt.js");
const { addNote, clearNotes } = await import("./memory/notes.js");

afterAll(() => {
  delete process.env.OPENLIVE_HOME;
  rmSync(dir, { recursive: true, force: true });
});

const seed = (text?: string) => updateMemory(() => (text ? [{ id: "n1", text, at: Date.now() }] : []));

beforeEach(async () => {
  seed();
  await clearNotes();
});

it("says who is who in five plain lines, with no second name for the same person", () => {
  const frame = computerFirstPerson();
  expect(frame.split("\n").filter((l) => l.trim()).length).toBeLessThanOrEqual(5);
  expect(frame.length).toBeLessThan(600);
  // One body, one person: every synonym is another candidate to mix up.
  expect(frame).not.toMatch(/\b(?:the user|the operator|this machine|owner)\b/i);
});

it("says a face on the screen is not the person in the room", () => {
  expect(computerFirstPerson()).toContain("People on the screen are not in the room");
});

it("says a transcript on the shared screen is this call itself, not another person", () => {
  expect(buildCompactLivePrompt()).toContain("A transcript or this app on the screen is this call, not other people");
  expect(buildLivePrompt([])).toContain('A chat or transcript on the shared screen is this call itself: he is still "you"');
});

it("names the person talking, not the owner of the computer", () => {
  expect(OWNER_FIRST_VISION).toMatch(/\bThe human in view is the person talking to you\b/);
  expect(OWNER_FIRST_VISION).not.toMatch(/\b(?:owner|the user|the operator)\b/i);
});

it("uses his own name once it is known", async () => {
  await addNote("My name is George.");
  expect(identityLine()).toContain('You are talking with George: say "you"');
  expect(identityLine()).toContain('never "George" in the third person');
  expect(computerFirstPerson()).toContain("George is the person talking to you");
  // The name rides the whole prompt, and the synonyms stay out of it.
  const said = buildLivePrompt([]);
  expect(said).toContain("George is the person talking to you");
  expect(said.toLowerCase()).not.toContain("operator");
  expect(said.toLowerCase()).not.toContain("this machine");
  expect(said.toLowerCase()).not.toContain("the user");
});

it("stays inside a fixed budget, so the bloat cannot creep back", () => {
  // The frame + rules + clock with no tools and no notes: 4584 chars on
  // 2026-12-10, down from a synonym-heavy identity paragraph. The cap leaves
  // 600 chars of headroom — one bloated paragraph of synonyms busts it.
  expect(buildLivePrompt([]).length).toBeLessThan(5200);
});

it("the compact prompt keeps every identity and sight law in a fraction of the space", () => {
  // A local model loaded at 4096 tokens cannot carry the full prompt plus its
  // tool schemas; the compact form is what rides instead. It must keep the
  // laws whose loss caused the camera/screen mix-ups, at well under half the
  // full prompt's size.
  const said = buildCompactLivePrompt();
  expect(said.length).toBeLessThan(buildLivePrompt([]).length / 2);
  expect(said.length).toBeLessThan(2600);
  expect(said).toContain("address him as \"you\"");
  expect(said).toContain("people on it are not in the room");
  expect(said).toContain("Each picture is labelled (webcam or shared screen)");
  expect(said).toContain("never invent details");
  expect(said).toContain("Never say something is done unless a tool of yours did it");
  expect(said).not.toMatch(/\b(?:the user|the operator|this machine)\b/i);
});

it("the compact prompt still names him once his name is known", async () => {
  await addNote("My name is George.");
  expect(buildCompactLivePrompt()).toContain("George is the person talking to you");
});
