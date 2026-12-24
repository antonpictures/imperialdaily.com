#!/usr/bin/env node
// Pause/resume the media playing in Chrome or Safari (macOS only).
// Usage: node scripts/youtube-watch.mjs pause|play|status|toggle [chrome|safari]
// No dependencies. Chrome needs View > Developer > Allow JavaScript from Apple Events;
// Safari needs Develop > Allow JavaScript from Apple Events.
//
// A pause remembers exactly which media elements it paused (in a tiny state file in
// tmpdir), so play resumes those and never starts a video the person paused themselves.
// That is what --auto / automatic callers rely on. Manual play falls back to any paused
// media with currentTime > 0 when no recall record exists.
import { execFile } from "node:child_process";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const OSA = "/usr/bin/osascript";
const STATE = process.env.OPENLIVE_WATCH_STATE || join(tmpdir(), `imperial-daily-watch-${process.getuid ? process.getuid() : "user"}.json`);
const BROWSERS = ["chrome", "safari"];
const APP_NAME = { chrome: "Google Chrome", safari: "Safari" };
const PROCESS_NAME = { chrome: "Google Chrome", safari: "Safari" };

// Collect every media element reachable in this document and same-origin child frames.
const WALK = `function W(doc,dep,out){var l=null;try{l=doc.querySelectorAll('video,audio');}catch(e){}if(l){for(var i=0;i<l.length;i++)out.push(l[i]);}if(dep>=3)return;var f=null;try{f=doc.querySelectorAll('iframe');}catch(e){}if(!f)return;for(var j=0;j<f.length;j++){try{var cd=f[j].contentDocument;if(cd)W(cd,dep+1,out);}catch(e){}}}`;

const PAUSE_JS = `(function(){${WALK}var ms=[];W(document,0,ms);if(!ms.length)return '';var idx=[];for(var i=0;i<ms.length;i++){var m=ms[i];if(!m||m.paused||m.ended)continue;try{m.pause();idx.push(i);}catch(e){}}var key=encodeURIComponent(location.href);return idx.length?('P|'+key+'|'+idx.join(',')):('N|'+key);})()`;

const STATUS_JS = `(function(){${WALK}var ms=[];W(document,0,ms);if(!ms.length)return '';var v=null,play=false;for(var i=0;i<ms.length;i++){if(!ms[i].paused&&!ms[i].ended){v=ms[i];play=true;break;}}if(!v){for(var k=0;k<ms.length;k++){if(!ms[k].ended){v=ms[k];break;}}}if(!v)v=ms[0];var t=Math.round((v.currentTime||0)*10)/10;var d=isFinite(v.duration)?Math.round(v.duration*10)/10:'';return 'S|'+ms.length+'|'+(play?1:0)+'|'+t+'|'+d+'|'+encodeURIComponent(location.href);})()`;
// Automatic play only resumes a paused YouTube video on a YouTube tab; any other
// paused site is the person's to resume.
const RESUME_YT_JS = `(function(){var host=location.hostname||'';if(!/(^|\\.)youtube\\.com$/.test(host))return '';${WALK}var ms=[];W(document,0,ms);for(var i=0;i<ms.length;i++){var m=ms[i];if(!m||m.ended||!m.paused)continue;if(isFinite(m.duration)&&m.currentTime>=m.duration-0.05)continue;try{var p=m.play();if(p&&p.catch)p.catch(function(){});return 'R|'+encodeURIComponent(location.href)+'|1';}catch(e){}}return '';})()`;
const isYouTubeUrl = (encoded) => {
  try {
    const u = new URL(decodeURIComponent(encoded));
    return /(^|\\.)youtube\\.com$|(^|\\.)youtu\\.be$/i.test(u.hostname);
  } catch { return /youtube\\.com|youtu\\.be/i.test(encoded); }
};

function resumeJs(targets) {
  const map = JSON.stringify(targets || null);
  return `(function(){${WALK}var ms=[];W(document,0,ms);if(!ms.length)return '';var key=encodeURIComponent(location.href);var map=${map};var n=0;if(map){var want=map[key];if(!want)return '';for(var k=0;k<want.length;k++){var m=ms[want[k]];if(!m||m.ended||!m.paused)continue;try{var p=m.play();if(p&&p.catch)p.catch(function(){});n++;}catch(e){}}}else{for(var i=0;i<ms.length;i++){var m2=ms[i];if(!m2||m2.ended||!m2.paused||!(m2.currentTime>0))continue;try{var p2=m2.play();if(p2&&p2.catch)p2.catch(function(){});n++;}catch(e){}break;}}return n?('R|'+key+'|'+n):(map?'':('N|'+key));})()`;
}

function quote(s) {
  return String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, " ");
}

function exec(cmd, args, input, timeout = 8000) {
  return new Promise((done) => {
    const child = execFile(cmd, args, { timeout, maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
      done({ ok: !err, out: String(stdout ?? ""), err: err ? String(stderr || err.message || err) : "" });
    });
    if (input !== undefined) child.stdin.end(input);
  });
}

async function isRunning(browser) {
  const r = await exec("/usr/bin/pgrep", ["-x", PROCESS_NAME[browser]], undefined, 3000);
  return r.ok && r.out.trim().length > 0;
}

function applescript(browser, js) {
  const app = APP_NAME[browser];
  const run = browser === "chrome"
    ? `set r to execute t javascript "${quote(js)}"`
    : `set r to do JavaScript "${quote(js)}" in t`;
  return `tell application "${app}"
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
          ${run}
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

const isPermission = (err) => /javascript|apple events|1720|1743|not (allowed|permitted)|turned off|disabled/i.test(err || "");

async function runIn(browser, js) {
  if (!(await isRunning(browser))) return { browser, lines: [], error: "" };
  const r = await exec(OSA, ["-"], applescript(browser, js));
  if (!r.ok) return { browser, lines: [], error: r.err };
  const text = r.out.trim();
  if (text.startsWith("__ERR__")) return { browser, lines: [], error: text.slice(7) };
  return { browser, lines: text ? text.split(/\r?\n/).filter(Boolean) : [], error: "" };
}

function readState() {
  try {
    const raw = JSON.parse(readFileSync(STATE, "utf8"));
    if (!raw || !Array.isArray(raw.entries)) return [];
    return raw.entries.filter((e) => e && (e.browser === "chrome" || e.browser === "safari") && typeof e.url === "string" && Array.isArray(e.indexes))
      .map((e) => ({ browser: e.browser, url: e.url, indexes: e.indexes.filter((n) => Number.isInteger(n) && n >= 0) }))
      .filter((e) => e.indexes.length > 0);
  } catch { return []; }
}

function readHeld() {
  try {
    const raw = JSON.parse(readFileSync(STATE, "utf8"));
    return { held: raw?.held === true, heldUrl: typeof raw?.heldUrl === "string" ? raw.heldUrl : "" };
  } catch { return { held: false, heldUrl: "" }; }
}

function writeState(entries, heldState) {
  try {
    const keep = heldState ?? readHeld();
    const tmp = `${STATE}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ entries, held: keep.held === true, heldUrl: keep.heldUrl || "" }));
    renameSync(tmp, STATE);
  } catch { /* best-effort */ }
}

const decode = (u) => { try { return decodeURIComponent(u); } catch { return u; } };
const uniq = (xs) => [...new Set(xs)];

export async function mediaControl(action, opts = {}) {
  const act = String(action || "status").toLowerCase();
  const prefer = opts.prefer || "";
  if (!["pause", "play", "status", "toggle", "auto-pause", "auto-play"].includes(act)) {
    return { ok: false, action: act, reason: "bad_action", message: "usage: youtube-watch.mjs pause|play|status|toggle [chrome|safari]" };
  }
  if (process.platform !== "darwin") return { ok: false, action: act, reason: "unsupported", message: "Media control needs macOS (Chrome/Safari AppleScript)." };

  const order = prefer === "safari" ? ["safari", "chrome"] : prefer === "chrome" ? ["chrome", "safari"] : BROWSERS;

  const scan = async (js, which = order) => {
    const running = await Promise.all(which.map(async (b) => [b, await isRunning(b)]));
    return Promise.all(running.map(async ([b, on]) => on ? runIn(b, js) : { browser: b, lines: [], error: "" }));
  };

  if (act === "status") {
    const scans = await scan(STATUS_JS);
    let best = null;
    for (const s of scans) {
      for (const line of s.lines) {
        const p = line.split("|");
        if (p[0] !== "S") continue;
        const item = {
          browser: s.browser, mediaCount: Number(p[1]) || 0, playing: p[2] === "1",
          currentTime: p[3] ? Number(p[3]) : null, duration: p[4] ? Number(p[4]) : null, url: decode(p[5] || ""),
        };
        if (!best || (item.playing && !best.playing)) best = item;
      }
    }
    if (best) return { ok: true, browser: best.browser, action: "status", paused: !best.playing, playing: best.playing, mediaCount: best.mediaCount, currentTime: best.currentTime, duration: best.duration, url: best.url, reason: "" };
    const err = scans.find((s) => s.error)?.error || "";
    return { ok: false, browser: prefer || (order[0] ?? "chrome"), action: "status", reason: isPermission(err) ? "permission" : err ? "error" : "no_video_tab", ...(err ? { message: err } : {}) };
  }

  const pause = async (actName) => {
    const old = readState();
    const scans = await scan(PAUSE_JS);
    const found = [];
    let sawMedia = false;
    const errors = [];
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
      return {
        ok: true, action: actName, paused: true, pausedNow: found.length, entries: found.length,
        browsers: uniq(found.map((e) => e.browser)), browser: found[0].browser,
        url: decode(found[0].url), reason: "",
      };
    }
    if (old.length) {
      return {
        ok: true, action: actName, paused: true, pausedNow: 0, entries: old.length, fromState: true,
        browsers: uniq(old.map((e) => e.browser)), browser: old[0].browser, url: decode(old[0].url), reason: "",
      };
    }
    const err = errors.find(isPermission) || errors[0] || "";
    if (err && isPermission(err)) return { ok: false, action: actName, paused: false, reason: "permission", message: err };
    if (sawMedia) return { ok: true, action: actName, paused: false, alreadyPaused: true, reason: "already_paused" };
    return { ok: false, action: actName, paused: false, reason: err ? "error" : "no_video_tab", ...(err ? { message: err } : {}) };
  };

  const play = async (actName, auto) => {
    // The owner is holding the video paused: only an explicit play releases it.
    if (auto && readHeld().held) return { ok: true, action: actName, paused: true, playing: false, held: true, reason: "held" };
    if (!auto && readHeld().held) writeState(readState(), { held: false, heldUrl: "" });
    const allEntries = readState();
    const entries = auto ? allEntries.filter((e) => isYouTubeUrl(e.url)) : allEntries;
    if (allEntries.length && !entries.length) writeState([]);
    if (entries.length) {
      const targets = {};
      for (const b of BROWSERS) {
        const mine = entries.filter((e) => e.browser === b);
        if (!mine.length) continue;
        targets[b] = {};
        for (const e of mine) targets[b][e.url] = e.indexes;
      }
      const scans = await Promise.all(BROWSERS.filter((b) => targets[b]).map(async (b) => (await isRunning(b)) ? runIn(b, resumeJs(targets[b])) : { browser: b, lines: [], error: "" }));
      let count = 0;
      for (const s of scans) for (const line of s.lines) {
        const p = line.split("|");
        if (p[0] === "R") count += Number(p[2]) || 0;
      }
      writeState([]);
      return {
        ok: true, action: actName, paused: false, playing: count > 0, resumed: count > 0, resumedCount: count,
        entries: entries.length, browsers: uniq(entries.map((e) => e.browser)), browser: entries[0].browser,
        url: decode(entries[0].url), reason: count > 0 ? "" : "not_resumed",
      };
    }
    if (auto) {
      const scans = await scan(RESUME_YT_JS);
      let count = 0;
      const urls = [];
      let winningBrowser;
      const errors = [];
      for (const s of scans) {
        if (s.error) errors.push(s.error);
        for (const line of s.lines) {
          const p = line.split("|");
          if (p[0] !== "R") continue;
          count += Number(p[2]) || 0;
          if (p[1]) urls.push(decode(p[1]));
          winningBrowser ??= s.browser;
        }
      }
      const err = errors.find(isPermission) || errors[0] || "";
      if (count > 0) return { ok: true, action: actName, paused: false, playing: true, resumed: true, resumedCount: count, browser: winningBrowser, url: urls[0] || "", reason: "" };
      return { ok: true, action: actName, paused: false, playing: false, resumed: false, entries: 0, reason: isPermission(err) ? "permission" : err ? "error" : "no_youtube", ...(err ? { message: err } : {}) };
    }

    // Manual play with no recall record: resume paused media that has played past 0.
    const scans = await scan(resumeJs(null));
    let count = 0, sawMedia = false;
    const errors = [];
    const urls = [];
    for (const s of scans) {
      if (s.error) errors.push(s.error);
      for (const line of s.lines) {
        const p = line.split("|");
        if (p[0] === "N") { sawMedia = true; continue; }
        if (p[0] !== "R") continue;
        sawMedia = true;
        count += Number(p[2]) || 0;
        if (p[1]) urls.push(decode(p[1]));
      }
    }
    const err = errors.find(isPermission) || errors[0] || "";
    if (count > 0) return { ok: true, action: actName, paused: false, playing: true, resumed: true, resumedCount: count, browser: order.find((b) => scans.find((s) => s.browser === b)?.lines.some((l) => l.startsWith("R"))), url: urls[0] || "", reason: "" };
    if (sawMedia) return { ok: true, action: actName, paused: false, playing: true, resumed: false, reason: "not_paused" };
    return { ok: false, action: actName, paused: false, resumed: false, reason: isPermission(err) ? "permission" : err ? "error" : "no_video_tab", ...(err ? { message: err } : {}) };
  };

  if (act === "pause" || act === "auto-pause") return pause(act);
  if (act === "play" || act === "auto-play") return play(act, act === "auto-play");
  // toggle
  const st = await mediaControl("status", opts);
  if (!st.ok && st.reason === "permission") return { ...st, action: "toggle" };
  if (st.ok && st.playing) { const r = await pause("toggle"); return { ...r, action: "toggle", toggledFrom: "playing" }; }
  const r = await play("toggle", false);
  return { ...r, action: "toggle", toggledFrom: st.ok ? "paused" : "none" };
}

export async function runCli(argv = process.argv.slice(2)) {
  const action = (argv[0] || "status").toLowerCase();
  const prefer = (argv[1] || "").toLowerCase();
  if (!["pause", "play", "status", "toggle", "auto-pause", "auto-play"].includes(action) || (prefer && prefer !== "chrome" && prefer !== "safari")) {
    console.error("usage: youtube-watch.mjs pause|play|status|toggle [chrome|safari]");
    process.exit(2);
  }
  const res = await mediaControl(action, { prefer });
  console.log(JSON.stringify(res));
  process.exit(0);
}

const invoked = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (invoked) void runCli();
