import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mintAnon, signSession } from "./authSession";
import { mayControlWatchMedia } from "./watchMediaAccess";

beforeEach(() => {
  process.env.ALICE_AUTH_SECRET = "test-secret-for-watch-access";
});
afterEach(() => {
  delete process.env.ALICE_AUTH_SECRET;
});

const cookie = (c: string) => `other=1; alice_session=${c}`;
const env = { ALICE_ALLOWED_EMAILS: "iantongeorge@gmail.com" };

describe("watch media access", () => {
  it("lets the owner's Google session through", () => {
    const c = signSession({ id: "iantongeorge@gmail.com", email: "iantongeorge@gmail.com", name: "George", kind: "google" });
    expect(mayControlWatchMedia(cookie(c), env)).toBe(true);
  });

  it("refuses anonymous visitors, other accounts and bad cookies", () => {
    expect(mayControlWatchMedia(null, env)).toBe(false);
    expect(mayControlWatchMedia(cookie(signSession(mintAnon())), env)).toBe(false);
    const stranger = signSession({ id: "x@example.com", email: "x@example.com", name: "X", kind: "google" });
    expect(mayControlWatchMedia(cookie(stranger), env)).toBe(false);
    expect(mayControlWatchMedia(cookie("v1.bad.sig"), env)).toBe(false);
  });

  it("falls back to ALICE_OWNER_EMAIL or the owner file when no allow-list", () => {
    const owner = signSession({ id: "me@example.com", email: "me@example.com", name: "Me", kind: "google" });
    expect(mayControlWatchMedia(cookie(owner), { ALICE_OWNER_EMAIL: "me@example.com" })).toBe(true);
    expect(mayControlWatchMedia(cookie(owner), {}, () => "me@example.com")).toBe(true);
    expect(mayControlWatchMedia(cookie(owner), {}, () => null)).toBe(false);
  });
});
