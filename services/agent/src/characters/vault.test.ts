import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { allowedGroupsFor, ensureVaultDirs, folderFor, mirrorExchange, readVaultMemory } from "./vault.ts";
import { registry } from "../capabilities/registry.js";
import { CHAT } from "../capabilities/profiles.js";
import type { Session } from "../capabilities/types.js";

describe("folder-scoped character", () => {
  it("scopes the Nelson Mandela card to one folder with files/find/web only", () => {
    expect(folderFor("mandela")).toBe("/Users/ioanganton/Music/Mandela Effect App/vault");
    expect(allowedGroupsFor("mandela")).toEqual(["files", "find", "web", "computer"]);
  });

  it("leaves Alice and the regular cast on the full tool set and the call workspace", () => {
    expect(folderFor("alice")).toBeNull();
    expect(allowedGroupsFor("alice")).toBeNull();
    expect(folderFor("codex")).toBeNull();
    expect(allowedGroupsFor("codex")).toBeNull();
    expect(allowedGroupsFor("radius")).toBeNull();
  });

  it("offers the scoped speaker files/find/web only, never shell or screen tools", () => {
    const base: Session = { clipboard: { read: async () => "", write: async () => {} }, openUrl: async () => "", share: { showing: () => null, frame: async () => null }, workspace: () => "/somewhere", emit: () => {} };
    const scoped = registry.tools(CHAT, { ...base, speakerId: "mandela" }).list.map((t) => t.name);
    for (const ok of ["list_dir", "read_file", "write_file", "edit_file", "find_files", "delegate"]) expect(scoped, ok).toContain(ok);
    for (const no of ["shell", "whatsapp_send", "add_connector", "insert_text"]) expect(scoped, no).not.toContain(no);
    const normal = registry.tools(CHAT, { ...base, speakerId: "maria" }).list.map((t) => t.name);
    expect(normal).toContain("add_connector");
  });

  it("gives the online hosted profile no computer, file or shell tools — even for Nelson", () => {
    const prev = process.env.OPENLIVE_PROFILE;
    process.env.OPENLIVE_PROFILE = "hosted";
    try {
      const armed: Session = {
        clipboard: { read: async () => "", write: async () => {} }, openUrl: async () => "",
        share: { showing: () => null, frame: async () => null }, workspace: () => "/somewhere", fence: () => "/somewhere", emit: () => {},
        speakerId: "mandela",
        device: {} as never, computer: { call: async () => ({}) } as never,
        foreground: { capture: async () => null } as never,
        insert: { commit: async () => {}, end: async () => {}, abandon: async () => {}, committed: () => "" } as never,
      };
      const names = registry.tools(CHAT, armed).list.map((t) => t.name);
      for (const no of ["click", "double_click", "type", "keypress", "screenshot", "read_screen_text", "shell", "open_url", "list_dir", "read_file", "write_file", "edit_file", "find_files"]) {
        expect(names, no).not.toContain(no);
      }
      expect(names).toContain("delegate"); // web research is the only capability Nelson keeps online
    } finally {
      if (prev === undefined) delete process.env.OPENLIVE_PROFILE; else process.env.OPENLIVE_PROFILE = prev;
    }
  });

  it("mirrors every exchange into interviews/YYYY/MM and keeps its meta current", () => {
    const dir = mkdtempSync(join(tmpdir(), "mandela-vault-"));
    try {
      ensureVaultDirs(dir);
      for (const sub of ["dossiers", "interviews", "sources", "summaries"]) expect(existsSync(join(dir, sub))).toBe(true);
      mirrorExchange(dir, {
        chatId: "chat-123", speakerId: "mandela", speakerName: "Nelson Mandela",
        ownerId: "iantongeorge@gmail.com", ownerName: "George",
        userText: "I remember a brown cornucopia.", assistantText: "When did you first notice it?",
        at: "2026-12-23T19:00:00.000Z",
      });
      mirrorExchange(dir, {
        chatId: "chat-123", speakerId: "mandela", speakerName: "Nelson Mandela",
        ownerId: "iantongeorge@gmail.com", ownerName: "George",
        userText: "Around 1995.", assistantText: "How old were you?",
        at: "2026-12-23T19:01:00.000Z",
      });
      const jsonl = join(dir, "interviews", "2026", "12", "chat-123.jsonl");
      const lines = readFileSync(jsonl, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      expect(lines).toHaveLength(4);
      expect(lines[0]).toMatchObject({ role: "user", who: "George", text: "I remember a brown cornucopia." });
      expect(lines[1]).toMatchObject({ role: "assistant", who: "Nelson Mandela", text: "When did you first notice it?" });
      const meta = JSON.parse(readFileSync(join(dir, "interviews", "2026", "12", "chat-123.meta.json"), "utf8"));
      expect(meta).toMatchObject({ chatId: "chat-123", ownerName: "George", messages: 4 });
      // The other chat's memories are read into the next speaker's prompt.
      mirrorExchange(dir, {
        chatId: "chat-visitor", speakerId: "mandela", speakerName: "Nelson Mandela",
        ownerId: "visitor@example.com", ownerName: "Visitor",
        userText: "I remember Berenstein Bears from 1992.", assistantText: "Where were you then?",
        at: "2026-12-23T19:30:00.000Z",
      });
      const memory = readVaultMemory(dir, 4500, "chat-123");
      expect(memory).toContain("Visitor: I remember Berenstein Bears from 1992.");
      expect(memory).not.toContain("brown cornucopia");
      expect(memory).toContain("SHARED ARCHIVE MEMORY");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
