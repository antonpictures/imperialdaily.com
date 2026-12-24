// What the owner just told the video to do. Runs on the owner's own final
// transcript, before the reply is sent, so every character (hosted or local)
// holds and releases the video at the owner's word with no model round-trip.

export type WatchIntent = "hold" | "play" | null;

const QUESTION_LEAD = /^(?:do|did|does|can|could|would|will|are|is|was|were|have|has|why|what|when|where|how|who)\b/i;

/** Normalize for matching, keeping apostrophes (don't) and letters/digits. */
function norm(raw: string): string {
  return raw.toLowerCase()
    .replace(/[\u2019\u2018]/g, "'")
    .replace(/[^\p{L}\p{N}' ]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** The video should be held paused (or kept paused) from this utterance. */
const HOLD_PATTERNS: RegExp[] = [
  // "pause the video", "stop it", "hold the video", "freeze it"
  /\b(?:pause|stop|freeze|hold|park)\s+(?:the\s+|this\s+|that\s+)?(?:video|it|playback|movie|clip|playing|play|youtube)\b/,
  // "keep it paused", "leave it on pause", "stay paused"
  /\b(?:keep|leave|let|stay|hold)\b.{0,28}\b(?:paused|on pause|stopped|frozen|on hold)\b/,
  // "don't play", "don't resume", "not press play", "no play", "not yet"
  /\b(?:don'?t|do not|never|not|no)\b(?:\s+\w+){0,4}\s+(?:play|resume|unpause|start|press play|hit play)\b/,
  /\b(?:not yet|hold off|no play|not ready to play|not ready for the video)\b/,
  /\bnot ready\b.{0,24}\b(?:video|play|resume)\b/,
  // "let's discuss this", "let's dwell on it", "talk about it", "stay on this"
  /\b(?:let'?s|let us|i want to|i wanna|we need to|we should|can we|i'?d like to)\s+(?:discuss|talk|dwell|go into|dig into|unpack|explore|think about|stay on|sit with)\b/,
  /\b(?:discuss|dwell on|talk about|stay on|hold on)\s+(?:this|that|it|here)\b/,
  // "for now", "until I say", "I'll tell you when to play", "while we talk"
  /\b(?:for now|for a minute|for a moment|for a bit|while we talk|while we discuss|until i say|till i say|until i tell you|till i tell you|i'?ll tell you when|tell you when to play|wait on the video|wait for the video)\b/,
  // Short commands: "wait", "hold on", "stop", "not yet"
  /^(?:wait|hold on|hang on|stop|pause|hold it|one moment|give me a minute|give me a second|let me think|let me talk|not yet)\b/,
];

/** The video should be played from this utterance. */
const PLAY_PATTERNS: RegExp[] = [
  // "play the video", "play it", "resume it", "start the video", "unpause"
  /\b(?:play|resume|unpause|restart|start)\s+(?:the\s+|this\s+|that\s+)?(?:video|it|playback|movie|clip|youtube|playing|again)\b/,
  /\b(?:press|hit)\s+play\b/,
  // "let it play", "keep it playing", "go ahead and play"
  /\b(?:let it|keep it|go ahead and|you can|you may|please|ok|okay|yes|yeah|now)\s+(?:play|playing|resume|resuming)\b/,
  /\b(?:video (?:back )?on|turn the video (?:back )?on|turn it (?:back )?on|back to the video)\b/,
  // Bare command: "play", "resume", "unpause"
  /^(?:play|resume|unpause|restart|start)\b/,
];

/** Only when the video is already held: "continue", "go on", "go ahead". */
const RELEASE_PATTERNS: RegExp[] = [
  /^(?:continue|carry on|go on|go ahead)\b/,
  /\b(?:you can continue|keep going|carry on)\b/,
];

/** Polite requests are commands, not questions about playback state:
 *  "can you press play?", "could you pause the video?", "you wanna press play?". */
const POLITE_HOLD: RegExp = /\b(?:can|could|would|will)\s+you\s+(?:please\s+)?(?:just\s+)?(?:pause|stop|freeze|hold)\s+(?:the\s+|this\s+|that\s+)?(?:video|it|playback|movie|clip|playing|play|youtube)\b/;
const POLITE_PLAY: RegExp[] = [
  /\b(?:can|could|would|will)\s+you\s+(?:please\s+)?(?:just\s+)?(?:press|hit)\s+play\b/,
  /\b(?:can|could|would|will)\s+you\s+(?:please\s+)?(?:just\s+)?(?:play|resume|unpause|restart|start)\s+(?:the\s+|this\s+|that\s+)?(?:video|it|playback|movie|clip|youtube|playing|again)\b/,
  /\b(?:wanna|want to)\s+(?:press|hit)\s+play\b/,
];

export function watchIntentFor(raw: string, held = false): WatchIntent {
  const rawTrim = raw.trim();
  if (!rawTrim) return null;
  const text = norm(rawTrim);
  if (!text) return null;
  const isQuestion = rawTrim.includes("?") || QUESTION_LEAD.test(text);
  // Questions ask about state, they do not command it ("did you pause it?") —
  // except a polite request ("can you press play?") which is a command.
  if (isQuestion) {
    if (POLITE_HOLD.test(text)) return "hold";
    if (POLITE_PLAY.some((re) => re.test(text))) return "play";
    return null;
  }
  if (HOLD_PATTERNS.some((re) => re.test(text))) return "hold";
  if (PLAY_PATTERNS.some((re) => re.test(text))) return "play";
  if (held && RELEASE_PATTERNS.some((re) => re.test(text))) return "play";
  return null;
}
