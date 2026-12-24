import { describe, expect, it } from "vitest";
import { blockedArgv, blockedShell, sensitivePath } from "./security.js";

describe("secret-path and keychain guardrails", () => {
  it("blocks keychain and browser credential commands", () => {
    expect(blockedShell('security find-generic-password -w -s "Chrome Safe Storage"')).toBeTruthy();
    expect(blockedShell('security find-generic-password -w -s "Cursor Safe Storage"')).toBeTruthy();
    expect(blockedShell("security dump-keychain")).toBeTruthy();
    expect(blockedShell("cat ~/Library/Keychains/login.keychain-db")).toBeTruthy();
    expect(blockedShell("cat ~/Library/Application Support/Google/Chrome/Default/Cookies")).toBeTruthy();
    expect(blockedShell("ls ~/Library/Application Support/Cursor")).toBeTruthy();
    expect(blockedShell("python3 -c \"import subprocess; subprocess.run(['security','find-generic-password','-s','Chrome Safe Storage'])\"")).toBeTruthy();
  });

  it("leaves ordinary coding commands alone", () => {
    expect(blockedShell("cd src && pnpm test")).toBeNull();
    expect(blockedShell("git status")).toBeNull();
    expect(blockedShell('grep -rn "security" src')).toBeNull();
    expect(blockedArgv(["node", "--check", "index.js"])).toBeNull();
  });

  it("blocks sensitive paths for file tools but not normal workspace paths", () => {
    expect(sensitivePath("/Users/u/Library/Keychains/login.keychain-db", "/Users/u")).toBeTruthy();
    expect(sensitivePath("/Users/u/Library/Application Support/Google/Chrome/Default/Cookies", "/Users/u")).toBeTruthy();
    expect(sensitivePath("/Users/u/.ssh/id_rsa", "/Users/u")).toBeTruthy();
    expect(sensitivePath("/Users/u/code/app/src/index.ts", "/Users/u")).toBeNull();
    expect(sensitivePath("/Users/u/Documents/notes.md", "/Users/u")).toBeNull();
  });
});
