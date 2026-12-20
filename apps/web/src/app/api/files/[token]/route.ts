import { NextResponse } from "next/server";
import { createReadStream, rmSync, rmdirSync, statSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { deleteFileForOwner, fileByToken, filesDirFor } from "@companion/db";
import { sessionOwner } from "@/lib/sessionOwner";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// A published file, for its owner only: unguessable token + session check, so
// one visitor's link never opens another visitor's file. Streams from disk,
// never a redirect (no path in the URL to traverse).
//
// `?inline=1` shows it in place (the file browser's preview) for types that
// cannot run script. Anything risky is served as plain text, so an uploaded
// HTML or SVG page is read, never executed. DELETE takes it out of the folder
// and off the disk, again only for its owner.

/** Types a browser may render in place without running anything. */
const SAFE_INLINE = /^(image\/(png|jpeg|webp|gif)|application\/pdf|text\/(plain|markdown|csv)|application\/json|video\/(mp4|webm|quicktime)|audio\/(mpeg|mp4|wav))$/;
/** Markup that is safe only as source: its characters are shown, not parsed. */
const AS_TEXT = /^(text\/html|image\/svg\+xml|text\/xml|application\/xml)$/;

const TOKEN = /^[0-9a-f]{32}$/;
const notFound = () => NextResponse.json({ error: "not found" }, { status: 404 });

export async function GET(req: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  if (!TOKEN.test(token)) return notFound();
  const { id: owner } = sessionOwner(req);
  const file = fileByToken(token);
  if (!file || file.owner !== owner) return notFound();
  let size = file.bytes;
  try {
    const st = statSync(file.path);
    if (!st.isFile()) return notFound();
    // The disk is the truth: a row can outlive an append or a replaced file.
    size = st.size;
  } catch {
    return notFound();
  }
  const inline = new URL(req.url).searchParams.get("inline") === "1";
  const mime = file.mime || "application/octet-stream";
  const shown = inline ? (SAFE_INLINE.test(mime) ? mime : AS_TEXT.test(mime) ? "text/plain; charset=utf-8" : "") : "";
  const base = {
    "content-type": shown || mime,
    "content-disposition": `${shown ? "inline" : "attachment"}; filename="${file.name.replace(/["\r\n]/g, "_")}"`,
    "cache-control": "private, no-store",
    "x-content-type-options": "nosniff",
    "accept-ranges": "bytes",
  };
  // Byte ranges: a video player seeks with Range, and without a 206 answer
  // Safari will not play the file at all and Chrome cannot scrub it.
  const range = req.headers.get("range")?.trim();
  const m = range && /^bytes=(\d*)-(\d*)$/.exec(range);
  if (m) {
    let start = m[1] ? Number(m[1]) : NaN;
    let end = m[2] ? Number(m[2]) : NaN;
    if (Number.isNaN(start)) {
      start = Math.max(0, size - (Number.isNaN(end) ? 0 : end));
      end = size - 1;
    } else if (Number.isNaN(end) || end >= size) {
      end = size - 1;
    }
    if (start > end || start >= size) {
      return new Response(null, { status: 416, headers: { "content-range": `bytes */${size}` } });
    }
    const stream = createReadStream(file.path, { start, end });
    return new Response(stream as unknown as BodyInit, {
      status: 206,
      headers: { ...base, "content-range": `bytes ${start}-${end}/${size}`, "content-length": String(end - start + 1) },
    });
  }
  const stream = createReadStream(file.path);
  // @ts-expect-error Node Readable streams as a web body
  return new Response(stream, {
    headers: { ...base, "content-length": String(size) },
  });
}

export async function DELETE(req: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  if (!TOKEN.test(token)) return notFound();
  const { id: owner } = sessionOwner(req);
  const file = fileByToken(token);
  // Another owner's token is indistinguishable from one that never existed.
  if (!file || file.owner !== owner) return notFound();
  // The row's path is ours, but a damaged store must not become a way to
  // delete anything on the machine: only inside this owner's folder.
  const root = resolve(filesDirFor(owner));
  const target = resolve(file.path);
  if (target !== root && !target.startsWith(root + sep)) return notFound();
  try {
    rmSync(target, { force: true });
  } catch {
    return NextResponse.json({ error: "could not delete it" }, { status: 500 });
  }
  // The folders are only there to hold files: an empty one goes with the last
  // file in it, up to the owner's root. rmdir refuses a non-empty folder.
  for (let d = dirname(target); d !== root && d.startsWith(root + sep); d = dirname(d)) {
    try { rmdirSync(d); } catch { break; }
  }
  deleteFileForOwner(owner, token);
  return NextResponse.json({ deleted: true }, { headers: { "cache-control": "private, no-store" } });
}
