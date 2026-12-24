// Guardrails for secrets: keychains, browser cookie/password stores and the
// macOS `security` CLI. Tool calls that would read them are refused before
// anything runs. This is a floor for the model-facing tools; the host OS still
// owns the keychain's own access control.
import { homedir } from "node:os";
import path from "node:path";

const BROWSER_DIRS = [
  "library/application support/google/chrome",
  "library/application support/chromium",
  "library/application support/bravesoftware",
  "library/application support/microsoft edge",
  "library/application support/firefox",
  "library/application support/arc",
  "library/application support/vivaldi",
  "library/application support/com.operasoftware.opera",
  "library/application support/dia",
  "library/safari",
  "library/cookies",
  "library/keychains",
  "library/application support/cursor",
  ".config/google-chrome",
  ".config/chromium",
  ".config/bravesoftware",
  ".config/microsoft-edge",
  ".config/vivaldi",
  ".config/opera",
  ".mozilla",
  ".thunderbird",
  "appdata/local/google/chrome/user data",
  "appdata/local/chromium/user data",
  "appdata/local/microsoft/edge/user data",
  "appdata/local/bravesoftware",
  "appdata/local/vivaldi",
  "appdata/roaming/mozilla",
  "appdata/roaming/opera software",
  "appdata/roaming/microsoft/credentials",
  "appdata/local/microsoft/credentials",
  "appdata/roaming/microsoft/protect",
  "appdata/roaming/microsoft/crypto",
];
const SECRET_DIRS = new Set([
  ".ssh", ".gnupg", ".aws", ".kube", ".password-store", ".docker", ".azure",
  ".config/gcloud", ".config/gh", ".local/share/keyrings", "keychains", "secrets",
]);
const SECRET_NAMES = /^(?:login|user)\.keychain(?:-db)?$|\.keychain(?:-db)?$|^(?:cookies|login data|web data|local state|key3\.db|key4\.db|logins\.json|cert9\.db)$/i;

/** Why `abs` is off-limits to the file and shell tools, or null when allowed. */
export function sensitivePath(abs: string, home: string = homedir()): string | null {
  const norm = abs.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const h = home.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const rel = norm === h ? "" : norm.startsWith(`${h}/`) ? norm.slice(h.length + 1) : norm.replace(/^\/+/, "");
  if (BROWSER_DIRS.some((d) => rel === d || rel.startsWith(`${d}/`) || norm.includes(`/${d}/`) || norm.endsWith(`/${d}`))) {
    return "browser profiles and keychains are protected — passwords and cookies cannot be read";
  }
  const segs = rel.split("/");
  if (segs.some((s) => SECRET_DIRS.has(s))) return "credential stores and keychains are protected";
  if (segs.some((s) => SECRET_NAMES.test(s))) return "password and cookie stores are protected";
  return null;
}

const BLOCKED_SHELL: { re: RegExp; why: string }[] = [
  { re: /(?:^|[\s;&|()])(?:\/usr\/bin\/)?security(?:\s|$)/i, why: "the macOS security/keychain CLI is blocked" },
  { re: /\b(?:find-generic-password|find-internet-password|dump-keychain|unlock-keychain|add-generic-password|delete-generic-password|set-keychain-password)\b/i, why: "keychain password access is blocked" },
  { re: /\b(?:chrome|cursor|brave|edge|chromium|vivaldi|opera|arc|dia)\s+safe storage\b/i, why: "browser safe-storage key access is blocked" },
  { re: /(?:library\/keychains|login\.keychain-db|\.keychain-db|keychains\/login)/i, why: "keychain files are protected" },
  { re: /(?:library\/application support\/(?:google\/chrome|chromium|bravesoftware|microsoft edge|firefox|arc|vivaldi|cursor)|library\/safari|library\/cookies|appdata\/(?:local|roaming)\/(?:google\/chrome|chromium|microsoft\/edge|mozilla|bravesoftware))/i, why: "browser profiles and cookie stores are protected" },
];

/** Why a shell command is forbidden, or null when it may run. */
export function blockedShell(command: string): string | null {
  const line = String(command ?? "");
  for (const { re, why } of BLOCKED_SHELL) if (re.test(line)) return `Refused: ${why}.`;
  return null;
}

/** Whether an argv's executable or any argument reaches a protected target. */
export function blockedArgv(argv: readonly string[]): string | null {
  const list = argv.map(String);
  const bin = path.basename(list[0] ?? "").toLowerCase();
  if (bin === "security" || bin === "securityd") return "Refused: the macOS security/keychain CLI is blocked.";
  return blockedShell(list.join(" "));
}
