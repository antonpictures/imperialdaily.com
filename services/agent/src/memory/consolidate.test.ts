// An age belongs to whoever it was said about: the owner's own words only,
// never someone else's age stored as the owner's.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "ol-consolidate-")); process.env.OPENLIVE_HOME = dir; vi.resetModules(); });
afterEach(() => { delete process.env.OPENLIVE_HOME; rmSync(dir, { recursive: true, force: true }); });

test("an age becomes the owner's only when they say it of themselves", async () => {
  const { quickFacts } = await import("./consolidate.ts");
  expect(quickFacts(["Alva is 22 years old"], "c1")).toEqual([]);
  expect(quickFacts(["she was 16 in 2019"], "c1")).toEqual([]);
  expect(quickFacts(["I'm 49 years old"], "c1")).toEqual([{ kind: "person", text: "The user is 49 years old.", chatId: "c1" }]);
  expect(quickFacts(["my age is 49"], "c1")).toEqual([{ kind: "person", text: "The user is 49 years old.", chatId: "c1" }]);
});

test("a name is only taken from an explicit introduction, never from 'I am …'", async () => {
  const { quickFacts } = await import("./consolidate.ts");
  // TV narration and ordinary sentences: "I am sorry" must not become a name.
  expect(quickFacts(["I am sorry."], "c1")).toEqual([]);
  expect(quickFacts(["I am watching a video about Julia."], "c1")).toEqual([]);
  expect(quickFacts(["my name is George"], "c1")).toEqual([{ kind: "person", text: "The user's name is George.", chatId: "c1" }]);
  expect(quickFacts(["call me Geo"], "c1")).toEqual([{ kind: "person", text: "The user's name is Geo.", chatId: "c1" }]);
});
