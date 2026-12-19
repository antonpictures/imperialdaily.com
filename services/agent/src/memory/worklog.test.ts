import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

const dir = mkdtempSync(join(tmpdir(), "ol-worklog-"));
process.env.OPENLIVE_HOME = dir;
process.env.OPENLIVE_CHARACTERS_DIR = join(dir, "characters");
const { mkdirSync, writeFileSync } = await import("node:fs");
mkdirSync(join(dir, "characters", "radius"), { recursive: true });
writeFileSync(join(dir, "characters", "radius", "CHARACTER.md"), "---\nname: Radius\ndesk: Inference\n---\n\nBody.\n");

const worklog = await import("./worklog.ts");
const { ASSISTANT_TOOLS } = await import("../capabilities/assistant.ts");
const { ToolSet } = await import("../capabilities/dispatch.ts");

afterAll(() => {
  delete process.env.OPENLIVE_HOME;
  delete process.env.OPENLIVE_CHARACTERS_DIR;
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  for (const f of ["owner.json", "anon-x.json"]) rmSync(join(dir, "data", "work-log", f), { force: true });
});

const entry = { whoId: "provider-inception", who: "Jeff's Inception Free", title: "NIO Inc shareholder briefing", kind: "PDF", line: "Cleopatra starring Tiffany Rothman" };

describe("the owner's work journal", () => {
  it("is empty until work is recorded, then names who made what on which line", () => {
    expect(worklog.readWorkLog()).toEqual([]);
    expect(worklog.workLogBlock()).toBe("");
    expect(worklog.appendWork({ ...entry, at: "2026-12-19T20:00:00Z" })).toBe(true);
    const block = worklog.workLogBlock();
    expect(block).toContain(`- Dec 19 · Jeff's Inception Free made "NIO Inc shareholder briefing" (PDF) on the Cleopatra starring Tiffany Rothman line`);
    expect(block).toContain("never claim a colleague's work");
  });

  it("drops a repeated newest entry and keeps attribution on the rest", () => {
    expect(worklog.appendWork(entry)).toBe(true);
    expect(worklog.appendWork(entry)).toBe(false);
    expect(worklog.appendWork({ ...entry, title: "Second brief" })).toBe(true);
    expect(worklog.readWorkLog().map((e: { title: string }) => e.title)).toEqual(["NIO Inc shareholder briefing", "Second brief"]);
  });

  it("keeps the newest entries within the cap and the prompt budget", () => {
    for (let i = 0; i < worklog.WORKLOG_MAX + 4; i++) {
      worklog.appendWork({ ...entry, title: `Brief number ${i} with a reasonably long title`, at: "2026-12-19T20:00:00Z" });
    }
    expect(worklog.readWorkLog()).toHaveLength(worklog.WORKLOG_MAX);
    const block = worklog.workLogBlock();
    const lines = block.split("\n").filter((l: string) => l.startsWith("- "));
    expect(lines.at(-1)).toContain("Brief number 28");
    expect(lines.reduce((n: number, l: string) => n + l.length + 1, 0)).toBeLessThanOrEqual(worklog.WORKLOG_BUDGET_CHARS);
  });

  it("is scoped to its owner", () => {
    worklog.appendWork(entry, "anon-x");
    expect(worklog.workLogBlock()).toBe("");
    expect(worklog.workLogBlock("anon-x")).toContain("NIO Inc shareholder briefing");
  });
});

describe("making a document records the work", () => {
  const tools = new ToolSet(ASSISTANT_TOOLS);
  const makeDoc = tools.list.find((t) => t.name === "make_document")!;
  const publish = tools.list.find((t) => t.name === "publish_file")!;

  it("attributes a PDF to its speaker and line in the owner's journal", async () => {
    const roster = { hostId: () => "radius", lineName: () => "Cleopatra starring Tiffany Rothman", participants: () => ["radius"], cast: () => [], set: () => {} };
    const ctx = { owner: "anon-x", speakerId: "radius", callRoster: roster, signal: new AbortController().signal, callId: "c1", context: null } as never;
    await makeDoc.execute!({ title: "Radius brief", text: "The market opened higher." }, ctx);
    const got = worklog.readWorkLog("anon-x");
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ whoId: "radius", who: "Radius", title: "Radius brief", kind: "PDF", line: "Cleopatra starring Tiffany Rothman" });
    // Remaking the same brief does not duplicate the journal entry.
    await makeDoc.execute!({ title: "Radius brief", text: "The market opened higher." }, ctx);
    expect(worklog.readWorkLog("anon-x")).toHaveLength(1);
  });

  it("records a published file by name and refuses nothing it made, and records none when it fails", async () => {
    const ctx = { owner: "anon-x", signal: new AbortController().signal, callId: "c1", context: null } as never;
    const made = await makeDoc.execute!({ title: "Notes", text: "one two three", format: "md" }, ctx);
    const url = (made as never as { content: { text: string }[] }).content[0]!.text.match(/\/api\/files\/([0-9a-f]{32})/)![1]!;
    void url;
    const src = join(dir, "thing.txt");
    writeFileSync(src, "hello");
    await publish.execute!({ path: src, label: "My Notes", folder: "january" }, ctx);
    expect(worklog.readWorkLog("anon-x").map((e: { title: string; kind: string }) => [e.title, e.kind])).toEqual([["Notes", "MD"], ["My Notes", "TXT"]]);
    const before = worklog.readWorkLog("anon-x").length;
    await publish.execute!({ path: join(dir, "missing.txt") }, ctx);
    expect(worklog.readWorkLog("anon-x")).toHaveLength(before);
  });
});
