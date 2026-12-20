import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

// One owner's file, one folder. The route must never open or delete another
// owner's file, never render markup as markup, and never delete outside the
// owner's folder even if a stored path says so.
const h = vi.hoisted(() => ({
  owner: "anon-a",
  token: "a".repeat(32),
  file: null as null | { token: string; owner: string; path: string; name: string; mime: string; bytes: number; created_at: string },
  dir: "",
  deleted: [] as string[],
}));

vi.mock("@/lib/sessionOwner", () => ({ sessionOwner: () => ({ id: h.owner, kind: "anon" }) }));
vi.mock("@companion/db", () => ({
  fileByToken: (t: string) => (h.file && h.file.token === t ? h.file : null),
  filesDirFor: () => h.dir,
  deleteFileForOwner: (_o: string, t: string) => { h.deleted.push(t); return h.file?.path ?? null; },
}));

const { GET, DELETE } = await import("./route");

const root = mkdtempSync(join(tmpdir(), "ol-files-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

beforeEach(() => {
  h.owner = "anon-a";
  h.deleted = [];
  h.dir = join(root, `owner-${Math.random().toString(36).slice(2)}`);
  mkdirSync(h.dir, { recursive: true });
  const path = join(h.dir, "brief.txt");
  writeFileSync(path, "hello");
  h.file = { token: h.token, owner: "anon-a", path, name: "brief.txt", mime: "text/plain", bytes: 5, created_at: "2026-01-01T00:00:00.000Z" };
});

const get = (qs = "") => GET(new Request(`http://x/api/files/${h.token}${qs}`), { params: Promise.resolve({ token: h.token }) });
const del = () => DELETE(new Request(`http://x/api/files/${h.token}`, { method: "DELETE" }), { params: Promise.resolve({ token: h.token }) });

describe("GET /api/files/:token", () => {
  it("streams the owner's file as a download by default", async () => {
    const r = await get();
    expect(r.status).toBe(200);
    expect(r.headers.get("content-disposition")).toContain("attachment");
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await r.text()).toBe("hello");
  });

  it("shows text and images in place when asked", async () => {
    const r = await get("?inline=1");
    expect(r.headers.get("content-type")).toBe("text/plain");
    expect(r.headers.get("content-disposition")).toContain("inline");
    expect(await r.text()).toBe("hello");
  });

  it("never renders markup as markup: an HTML file reads as plain text", async () => {
    h.file = { ...h.file!, mime: "text/html" };
    const r = await get("?inline=1");
    expect(r.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(await r.text()).toBe("hello");
  });

  it("is a 404 for another owner, and for a token that never existed", async () => {
    h.owner = "anon-b";
    expect((await get()).status).toBe(404);
    h.owner = "anon-a";
    expect((await GET(new Request("http://x"), { params: Promise.resolve({ token: "b".repeat(32) }) })).status).toBe(404);
  });

  it("answers a byte range with 206 and just those bytes, so a video can seek", async () => {
    const r = await GET(new Request(`http://x/api/files/${h.token}?inline=1`, { headers: { range: "bytes=1-3" } }), { params: Promise.resolve({ token: h.token }) });
    expect(r.status).toBe(206);
    expect(r.headers.get("content-range")).toBe("bytes 1-3/5");
    expect(r.headers.get("accept-ranges")).toBe("bytes");
    expect(await r.text()).toBe("ell");
    const open = await GET(new Request(`http://x/api/files/${h.token}`, { headers: { range: "bytes=2-" } }), { params: Promise.resolve({ token: h.token }) });
    expect(open.status).toBe(206);
    expect(await open.text()).toBe("llo");
  });

  it("is a 416 for a range past the end", async () => {
    const r = await GET(new Request(`http://x/api/files/${h.token}`, { headers: { range: "bytes=9-12" } }), { params: Promise.resolve({ token: h.token }) });
    expect(r.status).toBe(416);
    expect(r.headers.get("content-range")).toBe("bytes */5");
  });

  it("plays video in place, never as markup", async () => {
    const path = join(h.dir, "clip.mp4");
    writeFileSync(path, "fake");
    h.file = { ...h.file!, path, name: "clip.mp4", mime: "video/mp4" };
    const r = await get("?inline=1");
    expect(r.headers.get("content-type")).toBe("video/mp4");
    expect(r.headers.get("content-disposition")).toContain("inline");
  });
});

describe("DELETE /api/files/:token", () => {
  it("removes the file and its row for its owner", async () => {
    const path = h.file!.path;
    const r = await del();
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ deleted: true });
    expect(existsSync(path)).toBe(false);
    expect(h.deleted).toEqual([h.token]);
  });

  it("is a 404 for another owner, and deletes nothing", async () => {
    h.owner = "anon-b";
    expect((await del()).status).toBe(404);
    expect(existsSync(h.file!.path)).toBe(true);
    expect(h.deleted).toEqual([]);
  });

  it("refuses a stored path outside the owner's folder", async () => {
    const outside = join(root, "outside.txt");
    writeFileSync(outside, "keep me");
    h.file = { ...h.file!, path: outside };
    expect((await del()).status).toBe(404);
    expect(existsSync(outside)).toBe(true);
    expect(h.deleted).toEqual([]);
  });
});
