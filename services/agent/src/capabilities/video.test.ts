// edit_video: the fences around running ffmpeg on someone's footage folder.
// The render itself is exercised by the video-edit engine's own smoke test;
// here we pin who may call it and which folders it may touch, without
// spawning anything.
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LOCAL_OWNER } from "@companion/db";
import { editVideo } from "./video.js";

let root: string;
let inside: string;
let outside: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ol-video-"));
  inside = join(root, "footage");
  outside = mkdtempSync(join(tmpdir(), "ol-video-outside-"));
  mkdirSync(inside);
  process.env.OPENLIVE_PROFILE = "hosted";
});
afterEach(() => {
  delete process.env.OPENLIVE_PROFILE;
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

const ctx = (over: object = {}) => ({
  signal: new AbortController().signal,
  context: null,
  callId: "c1",
  workspace: () => root,
  owner: LOCAL_OWNER,
  emit: async () => {},
  ...over,
}) as never;

const said = (r: { content?: { text: string }[]; text?: string }) =>
  r.content ? r.content.map((p) => p.text).join(" ") : (r.text ?? "");

describe("who may edit video on the hosted site", () => {
  it("offers the tool to the owner's account only", () => {
    expect(editVideo.available?.({ owner: LOCAL_OWNER } as never)).toBe(true);
    expect(editVideo.available?.({ owner: "visitor@example.com" } as never)).toBe(false);
    expect(editVideo.available?.({} as never)).toBe(false);
  });

  it("refuses a hosted visitor again inside execute, whatever the tool list said", async () => {
    const r = await editVideo.execute({ folder: inside, brief: "a trailer" }, ctx({ owner: "visitor@example.com" }));
    expect(said(r)).toMatch(/Only the owner/);
  });

  it("is offered to everyone on a local install", () => {
    delete process.env.OPENLIVE_PROFILE;
    expect(editVideo.available?.({} as never)).toBe(true);
  });
});

describe("which folders it may touch", () => {
  it("refuses a folder outside the session's fence", async () => {
    const r = await editVideo.execute({ folder: outside, brief: "a trailer" }, ctx());
    expect(said(r)).toMatch(/can't reach that folder/);
  });

  it("refuses a folder that does not exist", async () => {
    const r = await editVideo.execute({ folder: join(root, "nope"), brief: "a trailer" }, ctx());
    expect(said(r)).toMatch(/can't reach that folder/);
  });

  it("refuses a music file outside the fence", async () => {
    const music = join(outside, "track.mp3");
    const r = await editVideo.execute({ folder: inside, brief: "a trailer", music }, ctx());
    expect(said(r)).toMatch(/can't reach that music file/);
  });

  it("refuses a storyboard outside the fence", async () => {
    const storyboard = join(outside, "storyboard.md");
    writeFileSync(storyboard, "# Skydive\n");
    const r = await editVideo.execute({ folder: inside, brief: "a trailer", storyboard }, ctx());
    expect(said(r)).toMatch(/can't reach that storyboard file/);
  });

  it("asks for a brief before doing any work", async () => {
    const r = await editVideo.execute({ folder: inside, brief: "  " }, ctx());
    expect(said(r)).toMatch(/what the video should be/);
  });
});
