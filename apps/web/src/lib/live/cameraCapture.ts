// Camera / screen → JPEG frames, Gemini-Live style. While a visual source is on
// we sample it at ~1fps into a small rolling buffer, so the "current view" is
// ALWAYS a real, recent frame. Each turn attaches the latest buffered frame; the
// `look` tool grabs a fresh HIGHER-res frame on demand. Works for the webcam
// (getUserMedia) or a shared screen/window (getDisplayMedia).
import { BackgroundMatte, compositeSharp } from "./backgroundMatte";

/** 8×8 average hash of a canvas, as 16 hex chars: identical scenes hash
 *  near-identically despite cursor/compression noise, new scenes don't. */
function avgHash(src: CanvasImageSource): string {
  const c = document.createElement("canvas");
  c.width = c.height = 8;
  const x = c.getContext("2d", { willReadFrequently: true })!;
  x.drawImage(src, 0, 0, 8, 8);
  const d = x.getImageData(0, 0, 8, 8).data;
  const lum: number[] = [];
  for (let i = 0; i < 64; i++) lum.push(0.299 * d[i * 4]! + 0.587 * d[i * 4 + 1]! + 0.114 * d[i * 4 + 2]!);
  const avg = lum.reduce((a, b) => a + b, 0) / 64;
  let bits = "";
  for (const v of lum) bits += v >= avg ? "1" : "0";
  let hex = "";
  for (let i = 0; i < 64; i += 4) hex += parseInt(bits.slice(i, i + 4), 2).toString(16);
  return hex;
}

/** Differing bits between two hex hashes — the same measure the server uses
 *  to decide two frames are the same view (≤6 bits apart = same scene). */
function hammingHex(a: string, b: string): number {
  let d = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    let x = parseInt(a[i]!, 16) ^ parseInt(b[i]!, 16);
    while (x) { d += x & 1; x >>= 1; }
  }
  return d;
}

export class CameraCapture {
  private stream?: MediaStream;
  private video: HTMLVideoElement;
  private canvas: HTMLCanvasElement;
  private buffer: { buf: ArrayBuffer; phash: string }[] = []; // rolling ~1fps frames, newest last
  private timer: ReturnType<typeof setInterval> | null = null;
  private sampleSize = 640; // camera default; screen bumps this so text stays legible
  private static BUFFER = 6; // keep ~6s of recent frames
  // Background blur, camera only: the model gets the person sharp and
  // everything behind them blurred, so the room is never legible unless the
  // person turns it off. The screen share is never blurred (its text matters).
  private blurBg = false;
  private matte: BackgroundMatte | null = null;
  private screenMode = false; // a screen share is never blurred (its text matters)

  constructor() {
    this.video = document.createElement("video");
    this.video.muted = true;
    this.video.playsInline = true;
    this.canvas = document.createElement("canvas");
  }

  async start(deviceId?: string, facingMode: "user" | "environment" = "user") {
    const video: MediaTrackConstraints = { width: { ideal: 1280 }, height: { ideal: 720 } };
    if (deviceId) video.deviceId = { exact: deviceId };
    else video.facingMode = facingMode; // phones: the front camera, so the AI can see the face
    this.sampleSize = 640;
    this.screenMode = false;
    this.blurBg = false;
    this.stream = await navigator.mediaDevices.getUserMedia({ video });
    this.video.srcObject = this.stream;
    await this.video.play();
    this.startSampling();
  }

  /** Turn the background blur on (the model then only ever sees the person,
   *  sharp, on a blurred ground). Camera only. Re-takes effect on the next frame. */
  setBlur(on: boolean) {
    this.blurBg = on;
    if (on && !this.matte) this.matte = new BackgroundMatte();
    if (!on) { this.matte?.dispose(); this.matte = null; }
  }

  /** Share a screen / window / tab. `onEnded` fires if the user stops sharing
   *  from the OS/browser chrome (the "Stop sharing" bar). A 4K TV is capped to
   *  1920×1080: the model samples at most 1600px anyway, so the full panel only
   *  makes huge frames and a sluggish tile. */
  async startScreen(onEnded?: () => void, displaySurface?: "monitor" | "window" | "browser") {
    // Screens carry small text: a full desktop shrunk to 1100px turns a terminal
    // line into a few pixels, which neither OCR nor the model can read. 1600
    // keeps it legible without making every turn picture enormous.
    this.sampleSize = 1600;
    this.screenMode = true;
    const capped: MediaTrackConstraints = { frameRate: { ideal: 3 }, width: { max: 1920 }, height: { max: 1080 }, ...(displaySurface && { displaySurface }) };
    try {
      this.stream = await navigator.mediaDevices.getDisplayMedia({ video: capped, audio: false });
    } catch (e) {
      // An engine that refuses size constraints on display capture still shares.
      if ((e as Error | null)?.name !== "TypeError") throw e;
      this.stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 3 } }, audio: false });
    }
    const track = this.stream.getVideoTracks()[0];
    if (track) {
      // Some builds accept the request and still hand back the native 4K track:
      // ask the track itself to scale down, best-effort.
      try { await track.applyConstraints({ width: { max: 1920 }, height: { max: 1080 } }); } catch { /* native size is fine */ }
    }
    this.video.srcObject = this.stream;
    await this.video.play();
    track?.addEventListener("ended", () => onEnded?.());
    this.startSampling();
  }

  private startSampling() {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.sample(); }, 1000);
    void this.sample(); // seed one immediately
  }
  private async sample() {
    const shot = await this.grabFull(this.sampleSize, 0.72);
    if (!shot) return;
    this.buffer.push(shot);
    if (this.buffer.length > CameraCapture.BUFFER) this.buffer.shift();
  }

  /** The latest sampled frame (attached to each turn). */
  async captureFreshest(): Promise<ArrayBuffer | null> {
    return this.buffer[this.buffer.length - 1]?.buf ?? this.grab(this.sampleSize, 0.72);
  }

  /** The latest sampled frame plus its perceptual hash: same scene reads
   *  near-identical even when pixels shifted, a new scene does not. */
  async captureFreshestHashed(): Promise<{ buf: ArrayBuffer; phash: string } | null> {
    return this.buffer[this.buffer.length - 1] ?? this.grabFull(this.sampleSize, 0.72);
  }

  /** Did the source move between the two newest samples? A video playing or a
   *  page scrolling changes the hash; a paused still does not. Free — the ~1fps
   *  buffer already holds both frames — and only ever true when the pixels
   *  actually differed, so "it's a video" is never said about a frozen photo. */
  recentMotion(): boolean {
    const n = this.buffer.length;
    if (n < 2) return false;
    return hammingHex(this.buffer[n - 1]!.phash, this.buffer[n - 2]!.phash) > 6;
  }
  /** A fresh, higher-res grab for the `look` tool (read small labels/text). */
  captureHiRes(size = 1280, q = 0.86): Promise<ArrayBuffer | null> { return this.grab(size, q); }

  private async grab(size: number, q: number): Promise<ArrayBuffer | null> {
    return (await this.grabFull(size, q))?.buf ?? null;
  }

  private async grabFull(size: number, q: number): Promise<{ buf: ArrayBuffer; phash: string } | null> {
    const v = this.video;
    if (!v.videoWidth) return null;
    const scale = Math.min(1, size / Math.max(v.videoWidth, v.videoHeight));
    const w = Math.round(v.videoWidth * scale);
    const h = Math.round(v.videoHeight * scale);
    this.canvas.width = w; this.canvas.height = h;
    const ctx = this.canvas.getContext("2d")!;
    ctx.drawImage(v, 0, 0, w, h);
    let out = this.canvas;
    if (this.blurBg && !this.screenMode) {
      const blurred = await this.applyBackgroundBlur(ctx, w, h);
      if (blurred) out = blurred; // the matte may have failed → fall back to the sharp frame
    }
    const buf = await new Promise<ArrayBuffer | null>((res) => out.toBlob((b) => (b ? b.arrayBuffer().then(res) : res(null)), "image/jpeg", q));
    return buf ? { buf, phash: avgHash(out) } : null;
  }

  /** The frame with the background blurred and the person kept sharp: blur the
   *  whole frame, then write the sharp pixels back over the matte's foreground.
   *  Camera only (screens skip this); null on matte failure → caller keeps sharp. */
  private async applyBackgroundBlur(ctx: CanvasRenderingContext2D, w: number, h: number): Promise<HTMLCanvasElement | null> {
    const matte = this.matte;
    if (!matte) return null;
    try {
      const blurPx = Math.max(4, Math.round(Math.min(w, h) * 0.05));
      const blurred = document.createElement("canvas");
      blurred.width = w; blurred.height = h;
      const bctx = blurred.getContext("2d")!;
      bctx.fillStyle = "#000";
      bctx.fillRect(0, 0, w, h);
      bctx.filter = `blur(${blurPx}px)`;
      bctx.drawImage(this.canvas, 0, 0, w, h);
      bctx.filter = "none";
      const mask = await matte.mask(this.canvas);
      return compositeSharp(ctx, blurred, mask, w, h);
    } catch {
      return null; // never let a matte hiccup kill the frame
    }
  }

  getStream() { return this.stream; }
  stop() {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    this.buffer = [];
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = undefined;
    this.video.srcObject = null;
    this.matte?.dispose();
    this.matte = null;
  }
}
