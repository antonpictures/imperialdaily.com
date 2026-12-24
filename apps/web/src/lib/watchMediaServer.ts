// Server-side control of the media playing in the user's Chrome or Safari (macOS).
// Used by /api/watch/media so the live voice loop can pause a video before the
// companion speaks and resume exactly that video afterwards. The same state file
// path is shared with the youtube-watch skill script, so a manual pause/resume and
// the automatic ducking never fight each other.
import { execFile } from "node:child_process";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type MediaAction = "pause" | "play" | "status" | "toggle" | "auto-pause" | "auto-play" | "hold" | "release";
type Browser = "chrome" | "safari";
interface Entry { browser: Browser; url: string; indexes: number[] }
export interface MediaResult {
  ok: boolean;
  action?: string;
  held?: boolean;
  browser?: string;
  browsers?: string[];
  paused?: boolean;
  pausedNow?: number;
  alreadyPaused?: boolean;
  fromState?: boolean;
  playing?: boolean;
  resumed?: boolean;
  resumedCount?: number;
  entries?: number;
  mediaCount?: number;
  currentTime?: number | null;
  duration?: number | null;
  url?: string;
  toggledFrom?: string;
  reason?: string;
  message?: string;
}

const OSA = "/usr/bin/osascript";
const BROWSERS: Browser[] = ["chrome", "safari"];
const APP_NAME: Record<Browser, string> = { chrome: "Google Chrome", safari: "Safari" };
const PROCESS_NAME: Record<Browser, string> = { chrome: "Google Chrome", safari: "Safari" };
const STATE_FILE = () => process.env.OPENLIVE_WATCH_STATE || join(tmpdir(), `imperial-daily-watch-${process.getuid ? process.getuid() : "user"}.json`);

const WALK = `function W(doc,dep,out){var l=null;try{l=doc.querySelectorAll('video,audio');}catch(e){}if(l){for(var i=0;i<l.length;i++)out.push(l[i]);}if(dep>=3)return;var f=null;try{f=doc.querySelectorAll('iframe');}catch(e){}if(!f)return;for(var j=0;j<f.length;j++){try{var cd=f[j].contentDocument;if(cd)W(cd,dep+1,out);}catch(e){}}}`;
const PAUSE_JS = `(function(){${WALK}var ms=[];W(document,0,ms);if(!ms.length)return '';var idx=[];for(var i=0;i<ms.length;i++){var m=ms[i];if(!m||m.srcObject||m.paused||m.ended)continue;try{m.pause();idx.push(i);}catch(e){}}var key=encodeURIComponent(location.href);return idx.length?('P|'+key+'|'+idx.join(',')):('N|'+key);})()`;
const STATUS_JS = `(function(){${WALK}var ms=[];W(document,0,ms);if(!ms.length)return '';var v=null,play=false;for(var i=0;i<ms.length;i++){var m=ms[i];if(!m||m.srcObject)continue;if(!m.paused&&!m.ended){v=m;play=true;break;}}if(!v){for(var k=0;k<ms.length;k++){var m2=ms[k];if(!m2||m2.srcObject||m2.ended)continue;v=m2;break;}}if(!v)return '';var n=0;for(var j=0;j<ms.length;j++){if(ms[j]&&!ms[j].srcObject)n++;}var t=Math.round((v.currentTime||0)*10)/10;var d=isFinite(v.duration)?Math.round(v.duration*10)/10:'';return 'S|'+n+'|'+(play?1:0)+'|'+t+'|'+d+'|'+encodeURIComponent(location.href);})()`;
const isYouTubeUrl = (encoded: string): boolean => {
  try {
    const u = new URL(decodeURIComponent(encoded));
    return /(^|\.)youtube\.com$|(^|\.)youtu\.be$/i.test(u.hostname);
  } catch { return /youtube\.com|youtu\.be/i.test(encoded); }
};

function resumeJs(targets: Record<string, number[]> | null): string {
  const map = JSON.stringify(targets);
  return `(function(){${WALK}var ms=[];W(document,0,ms);if(!ms.length)return '';var key=encodeURIComponent(location.href);var map=${map};var n=0;if(map){var want=map[key];if(!want)return '';for(var k=0;k<want.length;k++){var m=ms[want[k]];if(!m||m.srcObject||m.ended||!m.paused)continue;try{var p=m.play();if(p&&p.catch)p.catch(function(){});n++;}catch(e){}}}else{for(var i=0;i<ms.length;i++){var m2=ms[i];if(!m2||m2.srcObject||m2.ended||!m2.paused||!(m2.currentTime>0))continue;try{var p2=m2.play();if(p2&&p2.catch)p2.catch(function(){});n++;}catch(e){}break;}}return n?('R|'+key+'|'+n):(map?'':('N|'+key));})()`;
}

const quote = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, " ");

function run(cmd: string, args: string[], input?: string, timeout = 8000): Promise<{ ok: boolean; out: string; err: string }> {
  return new Promise((done) => {
    const child = execFile(cmd, args, { timeout, maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
      done({ ok: !err, out: String(stdout ?? ""), err: err ? String(stderr || err.message || err) : "" });
    });
    if (input !== undefined) child.stdin?.end(input);
  });
}

async function isRunning(browser: Browser): Promise<boolean> {
  const r = await run("/usr/bin/pgrep", ["-x", PROCESS_NAME[browser]], undefined, 3000);
  return r.ok && r.out.trim().length > 0;
}

function applescript(browser: Browser, js: string): string {
  const runLine = browser === "chrome"
    ? `set r to execute t javascript "${quote(js)}"`
    : `set r to do JavaScript "${quote(js)}" in t`;
  return `tell application "${APP_NAME[browser]}"
  if (count of windows) is 0 then return ""
  set out to ""
  set errMsg to ""
  repeat with w in windows
    repeat with t in tabs of w
      set u to ""
      try
        set u to URL of t
      end try
      if u starts with "http" or u starts with "file" then
        try
          ${runLine}
          if r is not "" then set out to out & r & linefeed
        on error m
          if errMsg is "" then set errMsg to m
        end try
      end if
    end repeat
  end repeat
  if out is "" and errMsg is not "" then return "__ERR__" & errMsg
  return out
end tell`;
}

interface Scan { browser: Browser; lines: string[]; error: string }

async function runIn(browser: Browser, js: string): Promise<Scan> {
  if (!(await isRunning(browser))) return { browser, lines: [], error: "" };
  const r = await run(OSA, ["-"], applescript(browser, js));
  if (!r.ok) return { browser, lines: [], error: r.err };
  const text = r.out.trim();
  if (text.startsWith("__ERR__")) return { browser, lines: [], error: text.slice(7) };
  return { browser, lines: text ? text.split(/\r?\n/).filter(Boolean) : [], error: "" };
}

const isPermission = (err: string) => /javascript|apple events|1720|1743|not (allowed|permitted)|turned off|disabled/i.test(err || "");

interface StoredMode { entries: Entry[]; held: boolean; heldUrl: string }

function readMode(): StoredMode {
  try {
    const raw = JSON.parse(readFileSync(STATE_FILE(), "utf8")) as { entries?: unknown; held?: unknown; heldUrl?: unknown };
    const entries = Array.isArray(raw?.entries) ? (raw.entries as Entry[]).filter((e) => e && (e.browser === "chrome" || e.browser === "safari") && typeof e.url === "string" && Array.isArray(e.indexes))
      .map((e) => ({ browser: e.browser, url: e.url, indexes: e.indexes.filter((n) => Number.isInteger(n) && n >= 0) }))
      .filter((e) => e.indexes.length > 0) : [];
    return { entries, held: raw?.held === true, heldUrl: typeof raw?.heldUrl === "string" ? raw.heldUrl : "" };
  } catch { return { entries: [], held: false, heldUrl: "" }; }
}

function writeMode(mode: StoredMode): void {
  try {
    const file = STATE_FILE();
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ entries: mode.entries, held: mode.held, heldUrl: mode.heldUrl }));
    renameSync(tmp, file);
  } catch { /* best-effort */ }
}

function readState(): Entry[] { return readMode().entries; }

/** Replace the recall list while preserving the owner's hold intent. */
function writeState(entries: Entry[]): void {
  const mode = readMode();
  writeMode({ ...mode, entries });
}

const decode = (u: string) => { try { return decodeURIComponent(u); } catch { return u; } };
const uniq = (xs: string[]) => [...new Set(xs)];

async function scanAll(js: string, order: Browser[] = BROWSERS): Promise<Scan[]> {
  const running = await Promise.all(order.map(async (b) => [b, await isRunning(b)] as const));
  return Promise.all(running.map(async ([b, on]) => on ? runIn(b, js) : { browser: b, lines: [], error: "" }));
}

async function control(action: MediaAction, prefer = ""): Promise<MediaResult> {
  if (!["pause", "play", "status", "toggle", "auto-pause", "auto-play", "hold", "release"].includes(action)) {
    return { ok: false, action, reason: "bad_action" };
  }
  if (process.platform !== "darwin") return { ok: false, action, reason: "unsupported", message: "Media control needs macOS (Chrome/Safari AppleScript)." };
  const order: Browser[] = prefer === "safari" ? ["safari", "chrome"] : prefer === "chrome" ? ["chrome", "safari"] : BROWSERS;

  if (action === "status") {
    const scans = await scanAll(STATUS_JS, order);
    let best: (MediaResult & { playing: boolean }) | null = null;
    for (const s of scans) for (const line of s.lines) {
      const p = line.split("|");
      if (p[0] !== "S") continue;
      const item = {
        ok: true, browser: s.browser, action: "status", paused: p[2] !== "1", playing: p[2] === "1",
        mediaCount: Number(p[1]) || 0, currentTime: p[3] ? Number(p[3]) : null,
        duration: p[4] ? Number(p[4]) : null, url: decode(p[5] || ""), reason: "",
      };
      if (!best || (item.playing && !best.playing)) best = item;
    }
    const mode = readMode();
    // A different video is a fresh context: the old hold belongs to the old clip.
    if (mode.held && mode.heldUrl && best?.url && best.url !== mode.heldUrl) {
      writeMode({ ...mode, held: false, heldUrl: "" });
    }
    if (best) return { ...best, held: readMode().held };
    const err = scans.find((s) => s.error)?.error || "";
    return { ok: false, browser: prefer || order[0], action: "status", held: mode.held, reason: isPermission(err) ? "permission" : err ? "error" : "no_video_tab", ...(err ? { message: err } : {}) };
  }

  const pause = async (act: string): Promise<MediaResult> => {
    const old = readState();
    const scans = await scanAll(PAUSE_JS, order);
    const found: Entry[] = [];
    let sawMedia = false;
    const errors: string[] = [];
    for (const s of scans) {
      if (s.error) errors.push(s.error);
      for (const line of s.lines) {
        const p = line.split("|");
        if (p[0] === "N") { sawMedia = true; continue; }
        if (p[0] !== "P") continue;
        sawMedia = true;
        const indexes = String(p[2] || "").split(",").map(Number).filter((n) => Number.isInteger(n) && n >= 0);
        if (indexes.length) found.push({ browser: s.browser, url: p[1] || "", indexes });
      }
    }
    if (found.length) {
      writeState(found);
      return { ok: true, action: act, paused: true, pausedNow: found.length, entries: found.length, browsers: uniq(found.map((e) => e.browser)), browser: found[0]!.browser, url: decode(found[0]!.url), reason: "" };
    }
    if (old.length) {
      return { ok: true, action: act, paused: true, pausedNow: 0, entries: old.length, fromState: true, browsers: uniq(old.map((e) => e.browser)), browser: old[0]!.browser, url: decode(old[0]!.url), reason: "" };
    }
    const err = errors.find(isPermission) || errors[0] || "";
    if (err && isPermission(err)) return { ok: false, action: act, paused: false, reason: "permission", message: err };
    if (sawMedia) return { ok: true, action: act, paused: false, alreadyPaused: true, reason: "already_paused" };
    return { ok: false, action: act, paused: false, reason: err ? "error" : "no_video_tab", ...(err ? { message: err } : {}) };
  };

  const play = async (act: string, auto: boolean): Promise<MediaResult> => {
    // The owner held the video on purpose: only an explicit play may release it.
    if (auto && readMode().held) return { ok: true, action: act, paused: true, playing: false, held: true, reason: "held" };
    const allEntries = readState();
    // Automatic play only resumes the media we paused for speech. Never a video
    // the person paused themselves: that is their choice, not ours to undo.
    const entries = auto ? allEntries.filter((e) => isYouTubeUrl(e.url)) : allEntries;
    if (allEntries.length && !entries.length) writeState([]);
    if (entries.length) {
      const targets: Partial<Record<Browser, Record<string, number[]>>> = {};
      for (const b of BROWSERS) {
        const mine = entries.filter((e) => e.browser === b);
        if (!mine.length) continue;
        targets[b] = {};
        for (const e of mine) targets[b]![e.url] = e.indexes;
      }
      const scans = await Promise.all(BROWSERS.filter((b) => targets[b]).map(async (b) => (await isRunning(b)) ? runIn(b, resumeJs(targets[b]!)) : { browser: b, lines: [], error: "" }));
      let count = 0;
      for (const s of scans) for (const line of s.lines) {
        const p = line.split("|");
        if (p[0] === "R") count += Number(p[2]) || 0;
      }
      writeState([]);
      // Stale indexes (a tab reloaded or navigated while paused) resume
      // nothing: in auto mode fall through to the YouTube-wide fallback below.
      if (count > 0) return { ok: true, action: act, paused: false, playing: true, resumed: true, resumedCount: count, entries: entries.length, browsers: uniq(entries.map((e) => e.browser)), browser: entries[0]!.browser, url: decode(entries[0]!.url), reason: "" };
      // Explicit play: the remembered tab may have reloaded, navigated or been
      // the call's own preview media — fall through to a fresh scan instead of
      // reporting not_resumed while a paused video sits in another tab.
    }
    if (auto) {
      // Nothing of ours to resume: do not touch a video the person paused.
      return { ok: true, action: act, paused: true, playing: false, resumed: false, entries: 0, reason: "not_ours" };
    }
    const scans = await scanAll(resumeJs(null), order);
    let count = 0, sawMedia = false;
    const errors: string[] = [];
    const urls: string[] = [];
    let winningBrowser: Browser | undefined;
    for (const s of scans) {
      if (s.error) errors.push(s.error);
      for (const line of s.lines) {
        const p = line.split("|");
        if (p[0] === "N") { sawMedia = true; continue; }
        if (p[0] !== "R") continue;
        sawMedia = true;
        count += Number(p[2]) || 0;
        if (p[1]) urls.push(decode(p[1]));
        winningBrowser ??= s.browser;
      }
    }
    const err = errors.find(isPermission) || errors[0] || "";
    if (count > 0) return { ok: true, action: act, paused: false, playing: true, resumed: true, resumedCount: count, browser: winningBrowser, url: urls[0] || "", reason: "" };
    if (sawMedia) return { ok: true, action: act, paused: false, playing: true, resumed: false, reason: "not_paused" };
    return { ok: false, action: act, paused: false, resumed: false, reason: isPermission(err) ? "permission" : err ? "error" : "no_video_tab", ...(err ? { message: err } : {}) };
  };

  if (action === "hold") {
    const r = await pause(action);
    const mode = readMode();
    const url = r.url || mode.entries[0]?.url || mode.heldUrl || "";
    writeMode({ ...mode, held: true, heldUrl: mode.heldUrl || url });
    return { ...r, held: true };
  }
  if (action === "release") {
    const mode = readMode();
    writeMode({ ...mode, held: false, heldUrl: "" });
    return { ok: true, action, held: false };
  }
  if (action === "pause" || action === "auto-pause") return pause(action);
  if (action === "auto-play") return play(action, true);
  if (action === "play") {
    const mode = readMode();
    if (mode.held) writeMode({ ...mode, held: false, heldUrl: "" });
    return play(action, false);
  }
  const st = await control("status", prefer);
  if (!st.ok && st.reason === "permission") return { ...st, action: "toggle" };
  if (st.ok && st.playing) return { ...(await pause("toggle")), action: "toggle", toggledFrom: "playing" };
  return { ...(await play("toggle", false)), action: "toggle", toggledFrom: st.ok ? "paused" : "none" };
}

// One operation at a time: a fast speech end can follow a pause immediately.
let queue: Promise<unknown> = Promise.resolve();
export function watchMediaControl(action: MediaAction, prefer = ""): Promise<MediaResult> {
  const next = queue.then(() => control(action, prefer), () => control(action, prefer));
  queue = next.catch(() => undefined);
  return next;
}

export const _watchMediaInternalsForTests = { PAUSE_JS, STATUS_JS, resumeJs, readState, writeState };
