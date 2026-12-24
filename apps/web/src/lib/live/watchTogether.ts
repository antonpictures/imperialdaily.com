// Pacing for watching a video together: while the video is playing, the audio
// the mic hears is the video's, not a user turn to answer immediately. We keep
// a rolling transcript, notice when the subject shifts, and let the companion
// comment on a human cadence: not on every sentence, and never silent forever.

/** Never comment sooner than this after the last comment. */
export const WATCH_MIN_GAP_MS = 11_000;
/** If still quiet this long while the video plays, ask for a comment anyway. */
export const WATCH_MAX_QUIET_MS = 25_000;
/** After switching to a different video, allow the first remark a bit sooner. */
export const WATCH_SWITCH_GRACE_MS = 6_000;
/** Enough new words in the buffer to judge a subject change. */
export const WATCH_MIN_WORDS = 5;
/** How often the client checks whether Chrome/Safari is playing a video. */
export const WATCH_POLL_MS = 2500;
/** Rolling transcript passed with one watch turn (characters). */
export const WATCH_BUFFER_CHARS = 3200;

export type WatchReason = "subject" | "quiet";

const STOP = new Set([
  "about", "after", "again", "also", "been", "before", "being", "because", "between", "both", "could", "does", "doing", "down", "each", "even", "every", "from", "going", "have", "having", "here", "into", "just", "know", "like", "more", "most", "much", "must", "never", "only", "other", "really", "right", "said", "same", "should", "some", "such", "than", "that", "their", "them", "then", "there", "these", "they", "thing", "think", "this", "those", "through", "very", "want", "well", "were", "what", "when", "where", "which", "while", "with", "would", "yeah", "your", "youre", "gonna", "wanna", "okay", "actually", "maybe", "something", "anything", "everything", "because", "people", "of", "the", "and", "for", "are", "but", "not", "you", "all", "can", "had", "her", "was", "one", "our", "out", "has", "his", "how", "its", "may", "new", "now", "old", "see", "two", "way", "who", "did", "get", "got", "let", "put", "say", "she", "too", "use",
]);

/** Significant words, lowercased: what a topic shift is measured on. */
export function contentWords(text: string): string[] {
  return (text.toLowerCase().match(/[a-z][a-z']{3,}/g) ?? [])
    .map((w) => w.replace(/^'+|'+$/g, ""))
    .filter((w) => w.length >= 4 && !STOP.has(w));
}

/**
 * Compare a new stretch of video speech with the current topic's words.
 * A change is a stretch with enough content whose words barely overlap what we
 * were just hearing. Returns the next topic window (reset on change).
 */
export function trackSubject(topic: readonly string[], text: string): { changed: boolean; topic: string[] } {
  const words = contentWords(text);
  if (words.length < 3) return { changed: false, topic: [...topic] };
  const known = new Set(topic);
  if (known.size < 4) return { changed: false, topic: [...new Set([...topic, ...words])].slice(-60) };
  const shared = words.filter((w) => known.has(w)).length;
  const changed = shared / words.length < 0.15;
  if (changed) return { changed: true, topic: [...new Set(words)].slice(-60) };
  return { changed: false, topic: [...new Set([...topic, ...words])].slice(-60) };
}

export interface WatchDecisionInput {
  playing: boolean;
  words: number;
  now: number;
  lastCommentAt: number;
  subjectChanged: boolean;
  minGapMs?: number;
  maxQuietMs?: number;
  minWords?: number;
}

/** When to ask the companion to consider a comment: a new subject (after the
 *  gap) or a silence that has gone on too long. Null = keep listening. */
export function watchCommentReason(i: WatchDecisionInput): WatchReason | null {
  if (!i.playing || i.words < (i.minWords ?? WATCH_MIN_WORDS)) return null;
  const since = i.now - i.lastCommentAt;
  if (since >= (i.maxQuietMs ?? WATCH_MAX_QUIET_MS)) return "quiet";
  if (since >= (i.minGapMs ?? WATCH_MIN_GAP_MS) && i.subjectChanged) return "subject";
  return null;
}

// Strong openers that mean "stop, I'm taking over" only when they name the
// companion or the video — a streamer in a video saying "wait" or "listen" is
// talking to his own computer, not to her.
const ADDRESSING = /^(?:ok(?:ay)?[, ]+)?(?:hey|hi|yo)\s+(?:alice|[\p{L}][\p{L}'-]*)\b/iu;
const VIDEO_COMMAND = /\b(?:pause|stop|mute|play|resume|unpause|quiet|be quiet|shh|shush|hold on|listen)\b[^.!?]{0,24}\b(?:video|movie|stream|playback|it)\b|\b(?:pause|stop|mute|play|resume|unpause)\s+(?:the\s+)?(?:video|movie|stream|playback)\b/i;
const NAME_COMMAND = /\b(?:pause|stop|mute|quiet|be quiet|shh|shush|listen|come back|wake up|answer me)\b/i;
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Is this short line meant for her rather than the video? While a video plays,
 * every utterance is taken for its soundtrack. A line is hers only when it
 * explicitly names her (or a live character) with a command, says "hey <name>",
 * or clearly asks to pause/stop/mute the video. A streamer's orders to his own
 * AI ("wait", "listen", "Jeff are you okay?") stay video audio.
 */
export function looksAddressed(text: string, names: readonly string[] = ["alice"]): boolean {
  const t = text.trim();
  if (!t) return false;
  const words = t.split(/\s+/).filter(Boolean);
  const all = [...new Set(["alice", ...names].map((n) => n.trim().toLowerCase()).filter(Boolean))];
  if (words.length <= 12) {
    if (VIDEO_COMMAND.test(t)) return true;
    for (const n of all) {
      const re = new RegExp(`\\b${escapeRe(n)}\\b`, "i");
      if (!re.test(t)) continue;
      if (ADDRESSING.test(t)) return true;
      // "Jeff, stop" / "Alice pause" — a name plus a direct command, not a
      // question like "Jeff are you okay?" from the streamer.
      if (NAME_COMMAND.test(t) && (t.toLowerCase().startsWith(n) || t.toLowerCase().startsWith(`hey ${n}`))) return true;
    }
  }
  // Longer lines still count when they clearly speak to a companion rather
  // than quote a video: a vocative at the start ("Jeff, why can't we ..."), or
  // a named companion inside a first-person/second-person sentence ("I'm 49,
  // why can't we live forever just like you Jeff"). A streamer's aside rarely
  // carries both frames around a live character's name.
  for (const n of all) {
    const name = escapeRe(n);
    if (new RegExp(`^\\s*(?:(?:hey|hi|yo|ok(?:ay)?)\\s+)?${name}\\s*[,:]`, "i").test(t)) return true;
    const hasName = new RegExp(`\\b${name}\\b`, "i").test(t);
    if (hasName && /\b(?:i|i'm|im|i've|i'd|i'll|me|my|we|we're|us|our)\b/i.test(t) && /\byou(?:'re|'ve|'ll|'d)?\b/i.test(t)) return true;
  }
  return false;
}
