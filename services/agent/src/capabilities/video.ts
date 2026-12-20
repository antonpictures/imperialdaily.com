import { spawn } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { LOCAL_OWNER } from "@companion/db";
import { bundledSkillsDir } from "../skills/catalog.js";
import { publishPath } from "./assistant.js";
import { isHostedProfile } from "./groups.js";
import type { Tool, ToolCtx, ToolResult } from "./types.js";

// Video editing for a folder of footage: the video-edit skill's engine
// (scripts/ve.py) runs locally - ffmpeg cuts, Pillow titles, a numpy score -
// and the finished file is published like any other download. Nothing leaves
// the machine, and the footage is only read.

const text = (t: string): ToolResult<null> => ({ content: [{ type: "text", text: t }], details: null });

/** Where the engine lives: inside the shipped video-edit skill folder. */
export function videoEngine(): string | null {
  const p = join(bundledSkillsDir(), "video-edit", "scripts", "ve.py");
  return existsSync(p) ? p : null;
}

/** A GUI app starts with a thin PATH. ffmpeg (homebrew) and the Python with
 *  Pillow/numpy are in the usual places, so they go first - without dropping
 *  whatever the user already has. */
function widePath(): string {
  const extra = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"];
  const cur = (process.env.PATH ?? "").split(":").filter(Boolean);
  return [...new Set([...extra, ...cur])].join(":");
}

/** The Python on the widened PATH, in its order - Homebrew's or /usr/local's
 *  (which carry Pillow and numpy) before Apple's bare one. Spawning by name
 *  would consult the app's own thin PATH instead, which is how a render ends
 *  up on a Python without Pillow. */
function findPython(): string {
  for (const dir of widePath().split(":")) {
    const p = join(dir, "python3");
    if (existsSync(p)) return p;
  }
  return "python3";
}

const ASPECTS = ["16:9", "9:16", "1:1", "4:5"] as const;
const STYLES = ["auto", "trailer", "reel", "music-video", "recap", "talking-head", "explainer"] as const;
const MAX_SECONDS = 180;
const RENDER_TIMEOUT_MS = 10 * 60_000;

type Args = { folder: string; brief: string; style?: (typeof STYLES)[number]; durationSec?: number; aspect?: (typeof ASPECTS)[number]; title?: string; music?: string; storyboard?: string };
type Details = { file: { url: string; name: string; bytes: number; mime: string } } | null;

/** The path must be inside what this session may already reach - the same
 *  fence the file tools use - never an arbitrary path from a model. */
function fencedPath(ctx: ToolCtx, raw: string, want: "dir" | "file"): string | null {
  try {
    const target = realpathSync(resolve(raw));
    const st = statSync(target);
    if (want === "dir" ? !st.isDirectory() : !st.isFile()) return null;
    const rootRaw = ctx.fence?.()?.trim() || ctx.workspace?.()?.trim() || homedir();
    const root = realpathSync(resolve(rootRaw));
    if (target !== root && !target.startsWith(root + sep)) return null;
    return target;
  } catch {
    return null;
  }
}

export const editVideo: Tool<Args, Details> = {
  name: "edit_video",
  group: "video",
  description: "Edit a folder of raw footage into a finished video, locally and free: cuts, punch-ins, titles, a cast card, dialogue from the footage, a generated score, captions and a final QA encode. Give the folder and a brief (what the video is, how long, the tone); it returns a download card with the rendered MP4. Never modifies the originals - everything lands in <folder>/out/.",
  parameters: {
    type: "object",
    properties: {
      folder: { type: "string", description: "Absolute path of the folder holding the footage (video files directly inside it)." },
      brief: { type: "string", description: "What the video should be, in the user's words: audience, message, tone, any must-have shots or lines." },
      style: { type: "string", enum: [...STYLES], description: "The kind of edit. Default auto, which reads the brief." },
      durationSec: { type: "number", description: "Target length in seconds (default 60, max 180)." },
      aspect: { type: "string", enum: [...ASPECTS], description: "Frame shape: 16:9 (default), 9:16 for shorts/reels, 1:1, 4:5." },
      title: { type: "string", description: "Name of the piece, shown on the end card and used in the file name." },
      music: { type: "string", description: "Absolute path to a music file to use instead of the generated score. Optional." },
      storyboard: { type: "string", description: "Absolute path to a storyboard the edit should follow (md, txt or json: shot order, lengths, title cards, exact clips). Optional; without it the brief alone plans the edit." },
    },
    required: ["folder", "brief"],
    additionalProperties: false,
  },
  // On the hosted site only the owner's own signed-in account may edit
  // video: strangers keep the hosted wall. Checked again in execute.
  available: (s) => !isHostedProfile() || s.owner === LOCAL_OWNER,
  promptGuidelines: [
    "`edit_video`: when they hand you a folder of footage and say edit it, cut it, make a trailer/reel/recap - call this with the folder and their brief, then tell them the video is rendering (it takes a minute or two) and stop. The finished file comes back as a download card.",
    "One-shot requests (\"Create a video about Skydive, footage in my Videos folder, storyboard in the Space Jason and I share\") follow the one-shot-video skill: locate the footage folder and the storyboard first, then call this ONCE with the brief, the storyboard path, and no duration when the storyboard has its own total. If a named place cannot be found, say exactly what you searched and ask one short question - never invent a path.",
    "Write the brief like a director: what it is for, the feeling, must-haves (\"show all characters\", \"end on the URL\"), length and shape. Do not paste the raw request.",
    "This is for FOOTAGE IN A FOLDER on this machine. If they mean a single file they already have, or a video from the web, ask for the folder or use the web tools first.",
  ],
  async execute(args, ctx) {
    if (isHostedProfile() && ctx.owner !== LOCAL_OWNER) return text("Only the owner's account can edit video on the hosted site.");
    const folder = fencedPath(ctx, String(args.folder ?? ""), "dir");
    if (!folder) return text("I can't reach that folder. Give me an absolute path to a folder of footage inside your files, and I'll edit it there.");
    const engine = videoEngine();
    if (!engine) return text("The video-edit engine isn't installed in this build, so I can't render video here.");
    const brief = String(args.brief ?? "").trim();
    if (!brief) return text("Tell me what the video should be - a one-line brief is enough.");
    const duration = args.durationSec === undefined ? null : Math.max(5, Math.min(MAX_SECONDS, Number(args.durationSec) || 60));
    const style = (STYLES as readonly string[]).includes(String(args.style)) ? String(args.style) : "auto";
    const aspect = (ASPECTS as readonly string[]).includes(String(args.aspect)) ? String(args.aspect) : "16:9";
    const music = String(args.music ?? "").trim();
    const argv = [engine, "auto", folder, "--brief", brief, "--style", style, "--aspect", aspect, "--fast"];
    // No duration named: the storyboard's own total (or the engine's 60s) rules.
    if (duration !== null) argv.push("--duration", String(duration));
    if (args.title?.trim()) argv.push("--title", args.title.trim());
    if (args.storyboard?.trim()) {
      const sb = fencedPath(ctx, args.storyboard.trim(), "file");
      if (!sb) return text("I can't reach that storyboard file. Give me an absolute path inside your files.");
      argv.push("--storyboard", sb);
    }
    if (music) {
      const m = fencedPath(ctx, music, "file");
      if (!m) return text("I can't reach that music file. It has to be an absolute path inside your files.");
      argv.push("--music", m);
    }
    await ctx.emit?.({ type: "status", text: `Editing the footage into a ${duration ? `${duration}s` : ""} ${aspect} video - this takes a minute or two.` });
    const child = spawn(findPython(), argv, { cwd: folder, env: { ...process.env, PATH: widePath() }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let lines = 0;
    child.stdout.on("data", (b: Buffer) => { stdout += b.toString(); });
    child.stderr.on("data", (b: Buffer) => {
      const s = b.toString();
      stderr += s;
      for (const line of s.split("\n")) {
        if (/^\s+\[\d+\/\d+\]/.test(line)) {
          lines += 1;
          if (lines % 5 === 0) void ctx.emit?.({ type: "status", text: `Rendering: ${line.trim().slice(0, 90)}` });
        }
      }
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), RENDER_TIMEOUT_MS);
    const aborted = () => child.kill("SIGKILL");
    ctx.signal?.addEventListener?.("abort", aborted, { once: true });
    const code: number | null = await new Promise((res) => {
      child.on("close", (c) => res(c));
      child.on("error", (e) => { stderr += `\n${String(e)}`; res(1); });
    });
    clearTimeout(timer);
    ctx.signal?.removeEventListener?.("abort", aborted);
    if (code !== 0) {
      const why = (stderr.match(/^(?:.*error.*|.*Error.*)$/m) ?? [""])[0].trim().slice(0, 300) || stderr.trim().split("\n").slice(-3).join(" ").slice(0, 300);
      return text(`The render didn't finish (exit ${code}). ${why || "No details from the engine."} The footage itself was not touched.`);
    }
    const found = /"video": "([^"]+)"/.exec(stdout);
    const video = found?.[1] ?? "";
    if (!video || !existsSync(video)) return text("The render finished but I can't find the output file. Check the folder's out/ directory.");
    const published = publishPath(ctx, video, { label: `${args.title?.trim() || "Edit"}.mp4`, maxBytes: 500 * 1024 * 1024 });
    if (!published.ok) return text(`The video rendered at ${video} but I couldn't publish it: ${published.why}.`);
    return {
      content: [{ type: "text", text: `The edit is ready: "${published.file.name}" (${(published.size / (1024 * 1024)).toFixed(1)} MB). The download card is under your reply - tell them it's there and what you made. The source folder's out/ has the plan and the file too.` }],
      details: { file: published.file },
    };
  },
};

export const VIDEO_TOOLS: Tool[] = [editVideo];
