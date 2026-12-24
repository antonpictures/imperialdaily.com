// Who may drive the video playing in the visitor's own browser through
// /api/watch/media. Locally (desktop/dev) the loopback rule in proxy.ts
// already scopes it to this machine. Hosted: the public site must never let a
// visitor run AppleScript on the server, so only the owner signed in with
// Google may use it — anonymous and other accounts get the same 404 the
// hosted route always returned.
import { sessionFromCookieHeader, verifySession } from "./authSession";

export interface WatchAccessEnv {
  ALICE_ALLOWED_EMAILS?: string;
  ALICE_OWNER_EMAIL?: string;
}

/** True only for the verified Google session of the owner (allow-list env
 *  first, else ALICE_OWNER_EMAIL, else the claimed owner file). */
export function mayControlWatchMedia(
  cookie: string | null | undefined,
  env: WatchAccessEnv,
  ownerFileEmail?: () => string | null,
): boolean {
  const id = verifySession(sessionFromCookieHeader(cookie));
  if (!id || id.kind !== "google" || !id.email) return false;
  const email = id.email.toLowerCase();
  const allowed = (env.ALICE_ALLOWED_EMAILS ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (allowed.length) return allowed.includes(email);
  const owner = (env.ALICE_OWNER_EMAIL ?? "").trim().toLowerCase() || ownerFileEmail?.()?.toLowerCase() || "";
  return !!owner && owner === email;
}
