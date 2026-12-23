"use strict";
// One stable local code-signing identity, so macOS TCC grants (Screen
// Recording, Accessibility, Camera, Microphone) survive rebuilds.
//
// Why: ad-hoc signatures are a hash of the exact binary, so every rebuilt
// binary looks like a new app to TCC and its grant evaporates — hence the
// disable-with-password / re-enable / restart dance after each rebuild. A
// named identity in the login keychain makes the designated requirement
// certificate-based, which is stable across rebuilds.
//
//   pnpm signing:setup            create the identity (once) + sign everything
//   node scripts/setup-signing-mac.cjs --electron-only
//                                 re-sign the dev Electron.app if needed (fast,
//                                 wired into predesktop:dev; never fails the launch)
//
// The identity is a self-signed cert for THIS Mac only: it signs local dev
// and packaged builds (CSC_NAME) so grants persist, and proves nothing to
// anyone else. Release signing stays electron-builder's CSC_* env secrets.

const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const IDENTITY = "OpenLive Local Dev";
const ELECTRON_ONLY = process.argv.includes("--electron-only");
const root = path.join(__dirname, "..");

const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: "utf8", ...opts });

function identityExists() {
  const r = run("security", ["find-identity", "-v", "-p", "codesigning"]);
  return r.status === 0 && (r.stdout || "").includes(IDENTITY);
}

function ensureIdentity() {
  if (identityExists()) { console.log(`[signing] identity "${IDENTITY}" already in keychain`); return true; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openlive-sign-"));
  const pass = "openlive-local-dev";
  try {
    console.log(`[signing] creating local identity "${IDENTITY}" (one time)…`);
    execFileSync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-keyout", path.join(dir, "key.pem"), "-out", path.join(dir, "cert.pem"),
      "-days", "3650", "-nodes", "-subj", `/CN=${IDENTITY}`,
      "-addext", "keyUsage=digitalSignature", "-addext", "extendedKeyUsage=codeSigning",
    ], { stdio: "ignore" });
    execFileSync("openssl", [
      "pkcs12", "-export", "-inkey", path.join(dir, "key.pem"), "-in", path.join(dir, "cert.pem"),
      "-name", IDENTITY, "-out", path.join(dir, "cert.p12"), "-passout", `pass:${pass}`,
    ], { stdio: "ignore" });
    execFileSync("security", ["import", path.join(dir, "cert.p12"), "-k", path.join(os.homedir(), "Library/Keychains/login.keychain-db"), "-P", pass, "-T", "/usr/bin/codesign"], { stdio: "ignore" });
    // Trust for code signing. May pop the standard macOS auth dialog once.
    const trusted = run("security", ["add-trusted-cert", "-d", "-r", "trustRoot", "-p", "codeSign", path.join(dir, "cert.pem")], { stdio: "inherit" });
    if (trusted.status !== 0) console.warn("[signing] trust step failed; signing still works locally, grants persist by certificate fingerprint.");
    return identityExists();
  } catch (e) {
    console.warn(`[signing] could not create the identity (${e.message.split("\n")[0]}); continuing ad hoc.`);
    return false;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function electronAppPath() {
  const pnpmDir = path.join(root, "node_modules", ".pnpm");
  if (!fs.existsSync(pnpmDir)) return null;
  for (const entry of fs.readdirSync(pnpmDir)) {
    if (!entry.startsWith("electron@")) continue;
    const app = path.join(pnpmDir, entry, "node_modules", "electron", "dist", "Electron.app");
    if (fs.existsSync(app)) return app;
  }
  return null;
}

function signElectron() {
  const app = electronAppPath();
  if (!app) { console.warn("[signing] dev Electron.app not found (run pnpm install first); skipping."); return; }
  const check = run("codesign", ["-dvv", app]);
  const text = `${check.stdout || ""}${check.stderr || ""}`;
  if (text.includes(IDENTITY)) return; // already stable-signed
  console.log("[signing] signing dev Electron.app with the local identity (one time per Electron install)…");
  const entitlements = path.join(root, "apps/desktop/build/entitlements.mac.plist");
  const signed = run("codesign", ["--force", "--deep", "--sign", IDENTITY, "--options", "runtime", "--timestamp", "--entitlements", entitlements, app], { stdio: "inherit" });
  if (signed.status !== 0) console.warn("[signing] Electron.app signing failed; continuing — grants for Electron may still reset on Electron reinstalls.");
}

function rebuildHelper() {
  console.log("[signing] rebuilding the computer-use helper with the stable identity…");
  const script = path.join(root, "native/openlive-cu/scripts/build.cjs");
  const r = spawnSync(process.execPath, [script, "--host-only"], {
    stdio: "inherit",
    env: { ...process.env, OPENLIVE_CU_SIGN_IDENTITY: IDENTITY },
  });
  if (r.status !== 0) console.warn("[signing] helper rebuild failed; run `pnpm native:build` with OPENLIVE_CU_SIGN_IDENTITY set.");
}

function main() {
  if (process.platform !== "darwin") { console.log("[signing] macOS only; nothing to do."); return; }
  if (ELECTRON_ONLY) {
    if (identityExists()) signElectron();
    else console.warn(`[signing] identity "${IDENTITY}" not found — run \`pnpm signing:setup\` once to stop grant resets.`);
    return;
  }
  if (!ensureIdentity()) return;
  rebuildHelper();
  signElectron();
  console.log("\n[signing] done. One last grant round, then it sticks across rebuilds:");
  console.log("  System Settings → Privacy & Security → Screen Recording + Accessibility");
  console.log('  Enable "Imperial Daily Computer Use" (helper) and "Electron" (dev app), then restart the app.');
  console.log("  Packaged builds keep grants too: CSC_NAME=\"OpenLive Local Dev\" pnpm desktop:build:mac");
}

main();
