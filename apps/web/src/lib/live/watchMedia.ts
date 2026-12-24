// Client half of automatic video ducking: when the companion starts speaking in
// a live call, pause whatever video is playing in Chrome/Safari; after the speech
// ends, resume exactly the media we paused. All requests are serialized so a fast
// "stop speaking then start again" cannot reorder pause and play.

const RESUME_DELAY_MS = 500;
const REQUEST_TIMEOUT_MS = 1800;

let wantPaused = false; // the latest intent from the voice engine
let paused = false;     // the server confirmed it is holding a video paused by us
let held = false;       // the owner asked to keep the video paused until they say play
let resumeTimer: ReturnType<typeof setTimeout> | undefined;
let queue: Promise<void> = Promise.resolve();
let lastUrl = "";
let lastPlaying = false;
let justResumedAt = 0;

interface MediaReply { ok?: boolean; paused?: boolean; playing?: boolean; resumed?: boolean; held?: boolean; url?: string; reason?: string }

async function post(action: "auto-pause" | "auto-play" | "status" | "hold" | "play" | "release"): Promise<MediaReply | null> {
  if (typeof fetch !== "function") return null;
  try {
    const res = await fetch("/api/watch/media", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action }),
      keepalive: true,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    return (await res.json()) as MediaReply;
  } catch { return null; }
}

/** Is a video playing (or is our pause the only reason it is stopped)? */
export function mediaPausedForSpeech(): boolean { return paused || wantPaused || held; }

/** The owner asked to keep the video paused: no automatic resume until play. */
export function videoHeld(): boolean { return held; }

/** Read the browser's playback state. Skips the AppleScript round-trip while
 *  our own pause is holding it, so she doesn't mistake her own pause for the
 *  user stopping the video. */
export async function refreshMediaStatus(): Promise<{ playing: boolean; active: boolean; url: string }> {
  // A held video is paused by us, but still ask the server so a switched tab
  // (a new video) can clear the old hold.
  if (mediaPausedForSpeech() && !held) return { playing: false, active: true, url: lastUrl };
  // Just after her own pause released, the video is playing again; don't let a
  // status sample race its first frame and misclassify the video's audio as user speech.
  if (!held && lastPlaying && Date.now() - justResumedAt < 1800) return { playing: true, active: true, url: lastUrl };
  const r = await post("status");
  if (r?.url) lastUrl = r.url;
  if (r && typeof r.held === "boolean") held = r.held;
  const playing = r?.playing === true && !held;
  lastPlaying = playing;
  return { playing, active: playing || held, url: r?.url || lastUrl };
}

function enqueue(work: () => Promise<void>): Promise<void> {
  const next = queue.then(work, work);
  queue = next.catch(() => undefined);
  return next;
}

/** Await this before the first syllable: the video is paused before she speaks. */
export function pauseVideoForSpeech(): Promise<void> {
  wantPaused = true;
  if (resumeTimer) { clearTimeout(resumeTimer); resumeTimer = undefined; }
  return enqueue(async () => {
    if (paused) return;
    const r = await post("auto-pause");
    if (r?.url) lastUrl = r.url;
    if (r?.ok && r.paused) {
      lastPlaying = false;
      if (wantPaused) { paused = true; return; }
      // Speech ended while the pause was in flight: undo it at once (unless
      // the owner asked to keep it paused).
      if (held) return;
      const back = await post("auto-play");
      if (back?.ok) { paused = false; if (back.resumed || back.playing) { lastPlaying = true; justResumedAt = Date.now(); } }
    }
  });
}

/** The owner said to keep the video paused: hold it until an explicit play. */
export function holdVideo(): Promise<void> {
  held = true;
  wantPaused = true;
  if (resumeTimer) { clearTimeout(resumeTimer); resumeTimer = undefined; }
  return enqueue(async () => {
    const r = await post("hold");
    if (r?.url) lastUrl = r.url;
    if (r?.ok && r.paused !== false) { paused = true; lastPlaying = false; }
  });
}

/** Explicit play from the owner: release any hold and start the video. */
export function playVideo(): Promise<void> {
  held = false;
  wantPaused = false;
  if (resumeTimer) { clearTimeout(resumeTimer); resumeTimer = undefined; }
  return enqueue(async () => {
    const r = await post("play");
    if (r?.ok) {
      paused = false;
      if (r.playing || r.resumed) { lastPlaying = true; justResumedAt = Date.now(); }
    }
  });
}

/** Clear a hold without playing (a new video, a new call): the video stays as it is. */
export function releaseVideoHold(): Promise<void> {
  held = false;
  if (resumeTimer) { clearTimeout(resumeTimer); resumeTimer = undefined; }
  return enqueue(async () => { await post("release"); });
}

/** Speech ended: resume after a short gap, unless she starts speaking again or
 *  the owner is holding the video paused for a discussion. */
export function resumeVideoAfterSpeech(immediate = false): void {
  if (held && !immediate) return; // stay paused until the owner says play
  wantPaused = false;
  if (resumeTimer) { clearTimeout(resumeTimer); resumeTimer = undefined; }
  const fire = () => {
    resumeTimer = undefined;
    void enqueue(async () => {
      if (wantPaused) return;
      // A call ending releases a hold; a normal turn never does.
      if (held) { held = false; await post("release"); }
      // On hang-up only undo our own pause.
      if (immediate && !paused) return;
      const r = await post("auto-play");
      if (r?.ok && !r.held) {
        paused = false;
        if (r.resumed || r.playing) { lastPlaying = true; justResumedAt = Date.now(); }
      }
    });
  };
  if (immediate) fire();
  else resumeTimer = setTimeout(fire, RESUME_DELAY_MS);
}

/** Test hook: forget local state without touching the server. */
export function _resetWatchMediaForTests(): void {
  wantPaused = false;
  paused = false;
  held = false;
  lastUrl = ""; lastPlaying = false; justResumedAt = 0;
  if (resumeTimer) { clearTimeout(resumeTimer); resumeTimer = undefined; }
  queue = Promise.resolve();
}
