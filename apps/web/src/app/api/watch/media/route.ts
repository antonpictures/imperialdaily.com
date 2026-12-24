import { appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { watchMediaControl, type MediaAction } from "@/lib/watchMediaServer";
import { mayControlWatchMedia } from "@/lib/watchMediaAccess";
import { ownerEmail } from "@/lib/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Automatic pause/resume of the video playing in the user's Chrome or Safari.
// Called by the live voice engine around speech. Local/desktop runs it for
// this machine; hosted runs it only for the owner signed in with Google — the
// public website never runs AppleScript for visitors or anonymous guests.
const hosted = () => (process.env.ALICE_PROFILE ?? process.env.NEXT_PUBLIC_PROFILE ?? "").trim() === "hosted";

export async function POST(req: Request) {
  if (hosted() && !mayControlWatchMedia(req.headers.get("cookie"), { ALICE_ALLOWED_EMAILS: process.env.ALICE_ALLOWED_EMAILS, ALICE_OWNER_EMAIL: process.env.ALICE_OWNER_EMAIL }, ownerEmail)) {
    return Response.json({ ok: false, reason: "unsupported" }, { status: 404 });
  }
  const body = (await req.json().catch(() => ({}))) as { action?: string };
  const raw = body.action;
  const action: MediaAction | null = raw === "pause" || raw === "auto-pause" ? "auto-pause"
    : raw === "play" ? "play"
    : raw === "auto-play" ? "auto-play"
    : raw === "hold" ? "hold"
    : raw === "release" ? "release"
    : raw === "status" ? "status"
    : null;
  if (!action) return Response.json({ error: "Unknown action." }, { status: 400 });
  const started = Date.now();
  const result = await watchMediaControl(action);
  if (action !== "status") try {
    appendFileSync(join(tmpdir(), "imperial-daily-watch-debug.log"), `${new Date().toISOString()} ${action} ${Date.now() - started}ms ${JSON.stringify(result)}\n`);
  } catch { /* debug only */ }
  return Response.json(result, { headers: { "cache-control": "no-store" } });
}
