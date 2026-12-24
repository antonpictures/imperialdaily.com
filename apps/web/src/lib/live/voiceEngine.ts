import { MicVAD } from "@ricky0123/vad-web";
import { AudioPlayer } from "./audioPlayback";
import { stt, tts, timedOn, type Heard, ttsStream, hasWebGPU, turnComplete, turnModelReady, activeSttEngine, nativeSttFailed, resetNativeFallbacks, warmNativeEngines } from "./models";
import { isJunk, isBackchannel, isSoftExcuse, classifyInterruption, spokenWordCount, endsMidThought, stripMarkdown, speechPieces, estimateSpeechMs, SentenceChunker, LISTENING, asksQuestion, stallWorthy, joinChunks } from "./voiceText";
import { octaveBands } from "./spectrum";
import { prosodyComplete } from "./prosody";
import { redemptionScale, tempoFactor, type TempoSample } from "./entrainment";
import { cueTone, type HoldCue } from "./holdCue";
import { holdVerdict, micWaitMs } from "./holdLive";
import { perf } from "./perf";
import { capturePart, nextCaptureReply } from "./ttsCapture";
import { loadPipelineConfig, familyInfo, variantInfo } from "./pipelineConfig";
import type { LanguageCode } from "@companion/shared";
import { compileLexicon, type Lexicon } from "@companion/shared/speech/lexicon";
import { normalizeAligned } from "@companion/shared/speech/normalize";
import { captionOnsets, heardText, paceWords, placeWords, spokenWords } from "@companion/shared/speech/timing";
import { AsrStream } from "./asrStream";
import { FrameRing } from "./pcm";
import { speechFrom, tapeVad } from "./tapeSpeech";
import { log } from "@/lib/log";
import { verifyVoice, voiceprintStatus, type Verdict } from "./voiceprint";
import { OtherVoices } from "@companion/shared/speech/voiceprint";
import { labelJudgment, sideTalk } from "./addressee";
import { type Feats } from "@companion/shared/speech/addressee";
import { speechStatsFast } from "./dspStats";

// The on-device conversation loop (replaces the old server pipeline). Silero VAD
// segments the user's speech; the selected STT engine transcribes it (Whisper in
// the browser or a native engine on the local agent: partials + a final, or a
// socket that transcribes while the user talks); a light "mid-thought" check
// holds through natural pauses; the final text goes to the server; the LLM's
// reply text streams back and is spoken by the selected TTS engine, chunk by
// chunk when it streams. Barge-in is a LOCAL decision, no server round-trip for audio.
export type EnginePhase = "idle" | "listening" | "thinking" | "speaking";

export interface VoiceEngineHandlers {
  onPhase: (p: EnginePhase) => void;
  onPartial: (text: string) => void;      // interim user caption (greyed)
  onUserText: (text: string, wordsAtMs: number[], speaker?: string, judged?: string, aside?: boolean) => void; // final user turn → send to server: each captionWords word's onset, ms into the turn's audio (its segments back to back); `speaker` "you" or "other N" when the voiceprint is on; `judged` its side talk judgment's id in the agent's log, when that is on; `aside` it was taken for side talk and sent on by hand

  onAgentText: (sentence: string, wordsAtMs: number[], totalMs?: number) => void; // agent caption chunk, now voicing: each captionWords word's onset from now (totalMs = synthesized duration of the chunk)
  onAgentTiming?: (wordsAtMs: number[], totalMs?: number) => void; // the chunk on screen, timed again once more of its audio is in
  onBargeIn: (spoken?: string) => void;     // cancel the LLM stream; `spoken` = what was actually voiced so far, undefined before this reply arrived
  // A mid-thought pause is being held: `until` = when it auto-sends (UI shows a
  // "waiting for you… tap to send" affordance); null = hold resolved/cancelled.
  onHold: (h: { until: number } | null) => void;
  /** True while user speech must NOT barge in — e.g. a permission ask is pending
   *  and the next utterance IS the answer. Cancelling there killed the very ask
   *  the user was answering (the chip vanished the moment they spoke). */
  holdBargeIn?: () => boolean;
  /** True when `text` settles the pending ask ("yes", "no"): its turn ends at
   *  once, since the turn model calls a bare "Yes." unfinished and would hold it. */
  answersAsk?: (text: string) => boolean;
  /** The mic track ended on its own: unplugged, or its permission revoked. The
   *  surface re-acquires a device and hands it to setStream. */
  onMicLost?: () => void;
  /** A finished sentence the side talk check took for talk to someone else:
   *  dropped, not sent. The surface can show it, and send it on a tap
   *  (sendAside). `judged`: as onUserText's. */
  onSideTalk?: (text: string, speaker?: string, judged?: string) => void;
  /** The user started talking: a segment that is not the agent's own echo. */
  onSpeechStart?: () => void;
  /** A push-to-talk hold's first frame with sound in it: the device is awake, words from here are heard. */
  onHoldLive?: () => void;
  /** A hold's microphone opened and still gave no sound once its device's wait was up (holdVerdict). */
  onHoldSilent?: () => void;
  /** Pause any video the person is watching before the first syllable plays.
   *  Awaited before synthesis/playback, so the pause lands before she speaks. */
  beforeSpeak?: () => Promise<void> | void;
  /** True while what the mic hears is a playing video's soundtrack, not the
   *  person: a finished utterance is ambient, never a user turn. Gets the
   *  words, so a line clearly addressed to her can still be a turn, and
   *  `isUser` from the voiceprint when it verified the enrolled user's voice
   *  (a person talking over the TV is never the TV). */
  ambient?: (text: string, isUser?: boolean) => boolean;
  /** A finished utterance heard while a video plays. Buffered for watching
   *  together; it must not barge in, open a turn, or cut the current reply. */
  onAmbientText?: (text: string) => void;
  /** Speech stopped (or the call ended): resume what beforeSpeak paused.
   *  immediate=true skips the short gap used so a quick next sentence does not flicker. */
  afterSpeak?: (immediate?: boolean) => void;
}

/** How a push-to-talk hold ended: its words sent on, none heard, or heard and not written down. */
export type HoldEnd = "heard" | "silent" | "lost";

/**
 * Turn-taking numbers for a surface that needs different ones from the user's
 * saved pipeline.
 *
 * Flow is the case this exists for: in a call the person can see the caption
 * and press a key, and being cut off early costs them a click. Hands-free there
 * is no key and no screen, so a sentence cut in half is sent, answered and
 * acted on before they can say the rest of it.
 */
export interface TurnTuning { threshold?: number; holdMs?: number; redemptionMs?: number; backchannels?: boolean }

const PARTIAL_MS = 500;      // min gap between interim transcriptions
const ONSET_GRACE_MS = 250;  // agent's own first syllable can't self-trigger barge-in
// A speaker's tail after the last chunk ends can still hit the mic for a beat;
// treat low-level mic energy in this window as echo, not a new user turn.
const ECHO_TAIL_MS = 450;
const MIN_UTTER_SAMPLES = 16000 * 0.25; // ignore <0.25s blips
const RMS_GATE = 0.006;      // reject near-silence; low enough to hear a soft talker
// vad-web 0.0.31 starts a segment preSpeechPadMs (default 800) before speech was
// detected, in 512-sample (32 ms) frames: 25 of them plus the frame that tripped it.
// A streamed utterance sends the same audio from the same point.
const PRE_SPEECH_FRAMES = Math.floor(800 / 32) + 1;
// The agent unloads a native engine after 5 idle minutes (native-worker.ts), so
// a long think or a quiet stretch mid-call would load it cold under the next
// sentence. A tick well inside that keeps it loaded; warmNativeEngines skips an
// engine that served a real request in the last minute.
const KEEP_WARM_MS = 2 * 60_000;
// Voiced time (Silero frames over the speech threshold) past which a sound over
// the reply is taken for talk before its words are in. Measured on macOS voices
// through Silero v6: one backchannel in each of the original ten languages voices 256-864 ms
// ("claro, claro" the longest), four laughing "ha"s 992 ms, while "mhm, right,
// okay" said as one runs 1760 ms. Human delivery is slower than a TTS voice's.
const BACKCHANNEL_MAX_MS = 1500;
// A pause acquired for speech but never followed by audio is resumed after
// this long: a stuck reply must not leave the person's video frozen.
const MEDIA_HOLD_MAX_MS = 12000;
// The voiceprint checks a segment at these voiced times, and two segments this
// alike are one other voice (tools/voiceprint, docs/ARCHITECTURE.md). One
// second already tells most other voices apart, so a reply they paused goes
// on; two seconds, far surer, must also pass before talk cuts the reply or a
// soft voice the echo check took for the agent's own barges in.
const GATE_MS = [1000, 2000];
const SAME_VOICE = 0.35;
// turn.backchannels: a held pause gets a listening sound once the user has
// talked this long, at most once per CUE_GAP_MS, at this gain (about -8 dB).
const CUE_AFTER_MS = 3000;
const CUE_GAP_MS = 8000;
const CUE_GAIN = 0.4;
// A slow first token gets a human stall instead of dead air: at most one per
// turn, cancelled the instant the reply starts, never over the user, and only
// on turns that actually think (questions and recalls — stallWorthy).
// A soft non-word only: a worded line ("Hmm, let me think.") read as a script
// after the second turn, so the wait stays a pause with a breath in it.
const STALL_MS = 900;
const STALL_LINES: Record<LanguageCode, string[]> = {
  en: ["Hmm…", "Mm…", "Uh…"], es: ["Mmm…", "Eh…"], fr: ["Hmm…", "Euh…"], de: ["Hm…", "Äh…"],
  it: ["Mmm…", "Ehm…"], pt: ["Hum…", "Éh…"], hi: ["हम्म…", "अहं…"], zh: ["嗯…", "呃…"],
  ja: ["うーん…", "えっと…"], ko: ["음…", "어…"], uk: ["Хм…", "Е…"], ru: ["Хм…", "Э…"],
};
const voiceKey = (v: ReplyVoice) => `${v.engine}|${v.voice}|${v.speed}|${v.lang}`;
// Held reply text (SentenceChunker) goes to the voice once the audio queued ahead
// falls to FEED_MARGIN times the time to synthesize everything not yet voiced, plus
// FEED_FLOOR_S for a hiccup (a busy agent, a GC pause). Synthesis runs 10-30 s ahead
// of the voice even under load (measured 2026-09-30: 0.002-0.05 s a character), so
// on most machines text waits until it fills a chunk; where synthesis barely keeps
// up, every sentence goes as it ends, as before. PACE_WEIGHT: an EWMA's weight for
// each new timing.
const FEED_MARGIN = 2;
const FEED_FLOOR_S = 1;
const PACE_WEIGHT = 0.3;
// How often a held announcement looks again for a gap in the conversation.
const ANNOUNCE_POLL_MS = 200;

/** A chunk in the TTS chain: its text, characters, and audio seconds still to come. */
type Job = { text: string; epoch: number; chars: number; sec: number };

/** The TTS settings one reply is spoken with, the pronunciation dictionary compiled once for it. */
type ReplyVoice = { engine: string; family: string; voice: string; speed: number; lang: LanguageCode; lexicon: Lexicon | null; guest?: boolean };
/** A voice picked for one reply: a voice id, and the engine that speaks it
 *  when it is not the user's own (a guest's cloned voice). */
export type ReplyVoiceSel = { voice: string; engine?: string; speed?: number };
const voiceNow = (speedFactor = 1, sel?: ReplyVoiceSel | null): ReplyVoice => {
  const { tts, language, pronunciations } = loadPipelineConfig();
  // A named engine the app knows routes the reply to it (a guest's clone);
  // anything else stays on the user's own engine.
  const engine = sel?.engine && variantInfo(sel.engine) ? sel.engine : tts.variant;
  return { engine, family: tts.family, voice: sel?.voice || tts.voice, speed: tts.speed * speedFactor * (sel?.speed ?? 1), lang: language, lexicon: compileLexicon(pronunciations, language), ...(sel && { guest: true }) };
};

/**
 * Which voice a speaker's reply uses: the card's own voice when the reply
 * can speak it — its own engine (a clone) whatever the user's engine is, or
 * a stock id the user's engine family lists — else the user's own voice.
 * A Kokoro stock voice on another family (Alice's af_heart under a cloned
 * global) routes to Kokoro instead of borrowing the global voice: every
 * card speaks as herself, never as the previous speaker.
 * Pure, so it is unit-tested without audio or a browser.
 */
export function resolveSpeakerVoice(voice: string | undefined, engine: string | undefined, speed?: number): ReplyVoiceSel | null {
  if (!voice) return null;
  // The owner's per-character rate rides along with whatever voice wins: it
  // scales the app's own speed rather than replacing it.
  const rate = speed && speed !== 1 ? { speed } : {};
  if (engine) {
    // A clone profile is synthesized by the agent service (/api/voice/tts —
    // cloneTts in models.ts) wherever the browser runs, so it passes through
    // as-is; a failure there rests the voice instead of borrowing another.
    if (engine === "clone") return { voice, engine, ...rate };
    return variantInfo(engine) ? { voice, engine, ...rate } : null;
  }
  const { tts } = loadPipelineConfig();
  const family = familyInfo("tts", tts.family);
  if (family?.voices?.some((v) => v.id === voice)) return { voice, ...rate };
  return familyInfo("tts", "kokoro")?.voices?.some((v) => v.id === voice) ? { voice, engine: "kokoro", ...rate } : null;
}

/** `b`, heard after `a`'s `aSamples` of audio, joined onto it. */
const joinHeard = (a: Heard, aSamples: number, b: Heard): Heard =>
  ({ text: [a.text, b.text.trim()].filter(Boolean).join(" "), at: [...a.at, ...b.at.map((t) => t + (1000 * aSamples) / 16000)] });

function rmsOf(a: Float32Array): number { let s = 0; for (let i = 0; i < a.length; i++) s += a[i]! * a[i]!; return Math.sqrt(s / a.length); }

/** Everything a hold hears, 16 kHz mono, from the moment the microphone opens. */
type Tape = { stop(lateMs: number): Promise<Float32Array>; peek(): Float32Array };
/** For a hold that began before the VAD could: loading it takes a moment, and
 *  words said meanwhile would be gone. A ScriptProcessor, not a worklet, since a
 *  worklet's module load is the very wait this covers. */
function tapeOf(stream: MediaStream): Tape {
  const ctx = new AudioContext({ sampleRate: 16000 });
  const node = ctx.createScriptProcessor(1024, 1, 1);
  const parts: Float32Array[] = [];
  let total = 0;
  node.onaudioprocess = (e) => { const p = e.inputBuffer.getChannelData(0).slice(); parts.push(p); total += p.length; };
  ctx.createMediaStreamSource(stream).connect(node);
  // A ScriptProcessor runs only on a path to the output. It writes nothing, so nothing plays.
  node.connect(ctx.destination);
  void ctx.resume();
  const all = () => {
    const out = new Float32Array(total);
    let off = 0;
    for (const p of parts) { out.set(p, off); off += p.length; }
    return out;
  };
  return {
    // Cut at the release, `lateMs` ago, on the context's clock: what came after it is not the hold's.
    async stop(lateMs) {
      const end = Math.max(0, Math.round((ctx.currentTime - lateMs / 1000) * 16000));
      for (let i = 0; i < 6 && total < end; i++) await new Promise((r) => setTimeout(r, 50)); // the last buffer, in flight
      node.onaudioprocess = null;
      void ctx.close();
      return all().subarray(0, end);
    },
    /** All of it so far, for a caption while the hold goes on. O(n) in its samples. */
    peek: all,
  };
}

export class VoiceEngine {
  private vad: MicVAD | null = null;
  private player: AudioPlayer;
  private chunker = new SentenceChunker();
  private phase: EnginePhase = "idle";

  private pending: Float32Array | null = null;   // held mid-thought utterance
  private pendingText = "";                        // its transcript, already computed in onSpeechEnd — reused on auto-send instead of re-transcribing
  private pendingAt: number[] = [];                // pendingText's word onsets in `pending`
  private holdTimer: ReturnType<typeof setTimeout> | null = null;
  private curBuf: Float32Array[] = [];           // frames since speech start (for partials)
  private curLen = 0;
  private lastPartialAt = 0;
  private partialMs = 0;                          // how long the last interim transcription took
  private partialBusy = false;
  private partialAbort: AbortController | null = null; // the interim transcription in flight
  private finalizing = false;
  private ptt = false;                            // push-to-talk held: accumulate until release, no auto-send
  private holdLive = false;                       // this hold has had a frame with sound (onHoldLive)
  private micWaitTimer: ReturnType<typeof setTimeout> | undefined; // the wait for that frame, from the device's open
  private holdCues = false;                       // a short tone as a hold turns live and as it ends
  private speakerId = "";
  private tape: Tape | null = null;               // the hold in progress, from the microphone's first frame
  private muted = false;                          // mirrors setMuted — PTT temporarily lifts a mute, then restores it
  private gated = false;                          // push to talk: the VAD runs only while a hold is down (setGate)
  // Set by stop(). A transcription still running then must not start a turn in a
  // call that has already ended.
  private stopped = false;

  private micRms = 0;
  // A dedicated analyser on the mic stream → a real frequency spectrum for the orb
  // while YOU talk (the VAD's frames only give amplitude, not per-band energy).
  private specCtx: AudioContext | null = null;
  private micAnalyser: AnalyserNode | null = null;
  private micFreq: Uint8Array | null = null;
  private micSrc: MediaStreamAudioSourceNode | null = null;
  private noiseFloor = 0.002;                     // learned room ambient (see onFrame/gate)
  private floors: number[] = Array(PRE_SPEECH_FRAMES).fill(this.noiseFloor); // noiseFloor before each of the last frames, oldest at floorAt
  private floorAt = 0;
  private epoch = 0;                              // bumped on barge-in; stales TTS + audio
  private captionSeq = 0;                         // counts captions shown: only the one on screen takes a new timing
  private ttsChain: Promise<void> = Promise.resolve();
  private speakingStartAt = 0;
  private mediaHeld = false;                      // beforeSpeak acquired a pause we owe afterSpeak
  private mediaSpoke = false;                     // audio for this hold actually played
  private mediaHeldAt = 0;                        // when the pause was acquired
  private mediaAudioAt = 0;                       // last moment her voice was audibly playing under it
  private mediaWatchdog: ReturnType<typeof setTimeout> | null = null;
  private turnSentAt = 0;                         // perf: when the final user text went out
  private spokenText = "";                         // what the agent has actually VOICED this reply (for barge-in cutoff)
  // The reply sentence playing now: the reply before it, its caption words' onsets, when it began.
  // `lag`: how long pauses have held it, added to every onset.
  private voicing: { before: string; text: string; at: number[]; t0: number; lag: number; total: number } | null = null;
  // Until this reply's first delta, a barge-in has nothing of it to cut: the server
  // may not even have the utterance yet, and an empty cut would wipe the reply before.
  private replyFed = false;
  // Fixed at the reply's first delta, so a settings change mid-reply applies
  // from the next one instead of switching voice between two sentences.
  private replyVoice: ReplyVoice | null = null;
  /** The speaking character's card voice, consumed by the next reply's first
   *  sentence. Null = the user's configured voice (host, or a card without one). */
  private pendingVoice: ReplyVoiceSel | null = null;
  /** The current speaker's voice, kept across turns: the listening sounds
   *  ("mm-hmm" cues) speak in it between turns, when no reply is pending —
   *  Cleopatra's cues are Tiffany's, not the global voice's. */
  private speakerVoice: ReplyVoiceSel | null = null;

  /** A multi-character call routed this turn to another voice: the reply now
   *  forming speaks in it (its own engine when the card names one — a guest's
   *  clone plays whatever the user's engine is). A new user turn discards an
   *  unconsumed override (pendingVoice), never the speaker's own voice. */
  setReplyVoice(sel: ReplyVoiceSel | null) {
    this.pendingVoice = sel;
    // A null selection (a card not loaded yet, a speaker with no card voice)
    // must not wipe the last known speaker voice: the thinking sound and the
    // out-of-band lines would fall back to the global clone and sound like a man.
    if (sel) this.speakerVoice = sel;
    if (sel && this.cueing()) void this.renderCues(voiceNow(this.tempo, sel));
  }
  // Per voice (voiceKey) on this machine: synthesis seconds and audio seconds per character.
  private paces = new Map<string, { synth: number; audio: number }>();
  // A voice's first synthesis carries its cold start (Kokoro native: 6 s against 1-2 s warm),
  // which kept its pace too slow to ever hold text, so it never sets the pace.
  private warmed = new Set<string>();
  // Chunks enqueued and not yet all synthesized: characters, and audio seconds still to come.
  private synthing = new Set<Job>();
  // The last reply chunk enqueued, until its synthesis begins: a later one joins it while that is safe.
  // Never the opening of a reply or of the step after a tool (`openingDue`), so it starts as fast as ever.
  private waiting: Job | null = null;
  private openingDue = true;
  private feedTimer: ReturnType<typeof setTimeout> | undefined;
  private captureReply = 0;  // the debug capture's id for this reply (ttsCapture.ts), and the chunks it has had so far
  private captureChunks = 0;
  // After a barge-in, IGNORE the interrupted reply's late deltas/done (they cross the
  // wire after the local cancel) until the next user turn re-arms — otherwise a
  // straggler delta gets the new epoch and is blurted over the user. Re-opened when a
  // new user turn is sent.
  private acceptingReply = true;
  // A reply is under way: from its user turn or first delta to its end or cut. Only
  // then does endAgentTurn idle the engine; a line said outside one idles itself.
  private replyOpen = false;
  // Lines from outside the conversation (a reminder going off), held for a gap in it.
  private announcing: string[] = [];
  private announceTimer: ReturnType<typeof setTimeout> | undefined;
  // The segment in progress started as the agent's own voice through the speakers.
  private echo = false;
  // The segment in progress cut into the agent's reply: said to be acted on now.
  private barged = false;
  // Talk over the agent pauses its voice until the words say what it was: set
  // to the phase the surface still shows, null once it resumed or was cut.
  private tentative: EnginePhase | null = null;
  /** Recent spoken turns' tempo, and the voice-speed nudge derived from it. */
  private tempoSamples: TempoSample[] = [];
  private tempo = 1;
  /** What the latest interim words over a paused reply were: semantic barge-in. */
  private interimClass: "backchannel" | "interrupt" | "unknown" = "unknown";
  private pausedAt = 0;
  private voicedMs = 0;                            // this segment's voiced time
  private hearing = false;                         // the VAD is inside a segment
  // Audio segments that arrived while the previous one was still finalizing (slow STT
  // on CPU/WASM) — deferred, not dropped, then re-processed so no speech is lost.
  private deferred: { audio: Float32Array; final?: Promise<Heard>; voiced: number; over: boolean }[] = [];
  private asr: AsrStream | null = null;          // open while the active STT engine streams
  private streaming = false;                      // this utterance's frames are going up the socket
  private ring = new FrameRing(PRE_SPEECH_FRAMES); // recent frames, sent when speech starts
  private uttEngine = "whisper";                  // the STT variant this utterance started on
  private ttsAbort: AbortController | null = null; // the sentence being synthesized, cut by barge-in
  // The microphone, opened through `open` whenever the VAD listens and stopped
  // whenever it pauses: push to talk holds it only while a hold is down.
  private open: (() => Promise<MediaStream>) | null = null;
  private stream: MediaStream | null = null;
  private micTrack: MediaStreamTrack | null = null;
  // vad-web's start and pause race each other across the device's open, so each
  // waits for the one before it.
  private micOps: Promise<unknown> = Promise.resolve();
  // The released hold's tape, still taking its last frames: the device it reads stops once it has them.
  private tapeEnd: Promise<unknown> | undefined;
  private keepWarm: ReturnType<typeof setInterval> | undefined;
  // The voiceprint (voiceprint.ts) when the setting is on and the user is
  // enrolled: this call's mic, which keys the user's print there.
  private print: { mic: string; gate: boolean } | null = null;
  private printFor: string | undefined;            // the mic syncVoiceprint last asked about
  private others = new OtherVoices(SAME_VOICE);
  private segment = 0;                             // counts segments, so a late verdict finds its own
  private dropped = 0;                             // segments up to this one were discarded
  private probe: Float32Array[] = [];              // this segment's frames while GATE_MS checks remain
  // The voiceprint's latest verdict on this segment. "other": the segment is
  // ignored like echo, unless all of it says otherwise at its end.
  private who: "asked" | "you" | "other" | null = null;
  private passed = 0;                              // GATE_MS checks this segment passed
  private pendingSpeaker: string | undefined;      // pendingText's speaker
  private pendingSide = false;                     // pendingText was judged side talk
  private pendingJudged: string | undefined;       // that judgment's id in the agent's log
  // For the side talk check's Feats: the user's running speech level (dB, over
  // their judged sentences, whatever the verdict), when the agent's voice last
  // sounded, the gap before this segment, and the voiceprint label of the segment before.
  private userDb: number | null = null;
  private agentSoundAt = 0;
  private segGap: number | null = null;
  private lastSpeaker: string | undefined;
  private speakerVoiced = 0;                       // the voiced ms pendingSpeaker was judged on
  // turn.backchannels: its own player, so the reply's echo, barge-in and pause
  // checks never hear it; the cues rendered per voice; when the last one played.
  private cuePlayer: AudioPlayer | null = null;
  private cues = new Map<string, { audio: Float32Array; rate: number }[]>();
  private stallTimer: ReturnType<typeof setTimeout> | null = null;
  private stallFired = false;
  private stallWish = "";            // the user's words, for the feeling at fire time
  private stallN = 0;                // rotates lines so one is never said twice running
  private stalls = new Map<string, { audio: Float32Array; rate: number } | null>();
  private cuedAt = -Infinity;
  private cueN = 0;
  // "ended" fires only when the browser ends a track, never for our own stop().
  private onMicEnded = () => { clearTimeout(this.micWaitTimer); this.h.onMicLost?.(); };

  // Accept a pre-primed player so audio can be unlocked DURING the Start click
  // (iOS blocks audio started after an await — see useLiveSession.start).
  constructor(private h: VoiceEngineHandlers, player?: AudioPlayer, private tuning: TurnTuning = {}) {
    this.player = player ?? new AudioPlayer();
    resetNativeFallbacks();
  }

  /** Opens or closes the streaming socket to match the engine in use now, so an
   *  engine switch or a fallback mid-call applies from the next utterance. */
  private syncAsr() {
    const e = activeSttEngine();
    const lang = loadPipelineConfig().language;
    if (this.asr?.engine === e && this.asr.lang === lang) return;
    this.asr?.close();
    this.asr = null;
    if (!variantInfo(e)?.variant.streaming) return;
    this.asr = new AsrStream(e, lang, {
      onPartial: (text) => {
        if (this.streaming && !this.tape && (this.phase === "listening" || this.tentative) && text && !isJunk(text)) this.heardPartial(this.pending ? `${this.pendingText} ${text}` : text);
      },
      onRefused: (why) => nativeSttFailed(e, new Error(why), true),
    });
  }

  /** The VAD closed `audio`: ask the socket for its final, if it was streamed. */
  private endStream(audio: Float32Array): Promise<Heard> | undefined {
    if (!this.streaming) return undefined;
    this.streaming = false;
    const lang = loadPipelineConfig().language;
    const final = this.asr!.end().then((f) => timedOn(f, audio, lang));
    final.catch(() => { /* handled where it is awaited; this only marks it handled while deferred */ });
    return final;
  }

  /** The user's saved turn-taking, with this surface's overrides on top. */
  private turnCfg() {
    const { turn, vad } = loadPipelineConfig();
    return {
      threshold: this.tuning.threshold ?? turn.threshold,
      holdMs: this.tuning.holdMs ?? turn.holdMs,
      // Pause patience follows the owner's recent cadence (clamped in entrainment.ts).
      redemptionMs: Math.round((this.tuning.redemptionMs ?? vad.redemptionMs) * redemptionScale(this.tempoSamples)),
      engine: turn.engine,
    };
  }

  /** `open` opens the microphone, each time the VAD starts listening: once for
   *  the session hands-free, at each press in push to talk. Rejects when the
   *  microphone is wanted now and cannot be opened. */
  async start(open: () => Promise<MediaStream>) {
    this.open = open;
    this.player.resume();
    // VAD sensitivity + trailing silence come from the user's pipeline config;
    // baked into MicVAD at construction, so edits apply on the next start().
    const vadCfg = { ...loadPipelineConfig().vad, redemptionMs: this.turnCfg().redemptionMs };
    const vad = await MicVAD.new({
      model: vadCfg.model,
      // vad-web defaults to listening on load, which would unmute a muted mic on a device swap.
      startOnLoad: false,
      // Silero worklet + onnx + ort wasm are vendored into /public/vad by
      // scripts/copy-voice-assets.mjs (predev/prebuild) — served same-origin,
      // no CDN dependency, versions track package.json.
      baseAssetPath: "/vad/",
      onnxWASMBasePath: "/vad/",
      // The caller's device and constraints (AEC on), and every track stopped on pause.
      getStream: () => this.acquire(),
      resumeStream: () => this.acquire(),
      pauseStream: async (s) => this.release(s),
      positiveSpeechThreshold: vadCfg.speechThreshold, // lower → picks up soft speech + faster barge-in
      negativeSpeechThreshold: Math.max(0.1, vadCfg.speechThreshold - 0.15),
      minSpeechMs: 250,
      // Wait through short natural pauses before ending a turn. Kept modest because
      // Smart-Turn v3 (semantic end-of-turn) + the mid-thought hold below already
      // catch premature ends — so we don't need a long silence buffer, and shaving it
      // takes real latency off every turn. ponytail: raise toward 700 if it starts
      // cutting slow talkers off mid-sentence.
      redemptionMs: vadCfg.redemptionMs,
      onSpeechStart: () => this.onSpeechStart(),
      onSpeechEnd: (audio) => { void this.onSpeechEnd(audio, this.endStream(audio)); },
      onFrameProcessed: (p, frame) => this.onFrame(frame, p.isSpeech >= vadCfg.speechThreshold),
      onVADMisfire: () => { this.streaming = false; this.segmentLost(); if (this.phase === "listening") this.setPhase("idle"); this.settleGate(); },
    });
    // Stopped while the VAD loaded (a mic swap racing hang-up): nothing may keep listening.
    if (this.stopped) { void vad.destroy().catch(() => { /* */ }); return; }
    this.vad = vad;
    this.syncAsr();
    warmNativeEngines();
    if (this.cueing()) void this.renderCues(voiceNow());
    clearInterval(this.keepWarm);
    this.keepWarm = setInterval(warmNativeEngines, KEEP_WARM_MS);
    // A device swap rebuilds the VAD through here, and a muted mic must stay muted.
    if ((!this.muted && !this.gated) || this.ptt) await this.listen(true);
    if (this.stopped) return;
    // Only a segment the old VAD was hearing is gone; a reply keeps its phase.
    if (this.phase === "listening") this.setPhase("idle");
  }

  /** The voiceprint applies to this call only once the agent says the user is
   *  enrolled on it; until then, and without the agent, speech is not checked. */
  private async syncVoiceprint() {
    const mode = loadPipelineConfig().voiceprint, mic = this.micTrack?.label ?? "";
    this.printFor = mic;
    this.print = null;
    if (mode === "off") return;
    const s = await voiceprintStatus();
    if (s?.installed && s.enrolled && !this.stopped && mic === this.printFor) this.print = { mic, gate: mode === "gate" };
  }

  /** The VAD's getStream: the microphone opened, and everything that reads it pointed at it. */
  private async acquire(): Promise<MediaStream> {
    const s = await this.open!();
    this.stream = s;
    this.micTrack = s.getAudioTracks()[0] ?? null;
    this.micTrack?.addEventListener("ended", this.onMicEnded);
    this.setupMicSpectrum(s);
    if ((this.micTrack?.label ?? "") !== this.printFor) void this.syncVoiceprint();
    return s;
  }
  /** The VAD's pauseStream: every track stopped, so the device and the system's
   *  microphone indicator go off, after a released hold's tape has its last frames. */
  private release(s: MediaStream) {
    const after = this.tapeEnd;
    this.tapeEnd = undefined;
    const stop = () => s.getTracks().forEach((t) => t.stop());
    if (after) void after.then(stop, stop);
    else stop();
    if (s !== this.stream) return;
    this.micTrack?.removeEventListener("ended", this.onMicEnded);
    this.stream = null;
    this.micTrack = null;
    try { this.micSrc?.disconnect(); } catch { /* */ }
    this.micSrc = null;
    this.micRms = 0;
  }
  /** Starts or pauses the VAD, and so opens or lets go of the microphone, once
   *  every call before it is done. A hold is taped from the stream the start
   *  leaves open, its first frame on. */
  private listen(on: boolean): Promise<void> {
    const op = this.micOps.then(async () => {
      const vad = this.vad;
      if (!vad) return;
      if (!on) return vad.pause();
      try { await vad.start(); }
      catch (e) {
        // vad-web marks itself listening before the device opens: paused, the next start opens it again.
        await vad.pause().catch(() => { /* */ });
        throw e;
      }
      if (this.ptt && !this.tape && this.micTrack) {
        this.tape = tapeOf(new MediaStream([this.micTrack]));
        void tapeVad(loadPipelineConfig().vad.model).catch(() => {});
      }
    });
    this.micOps = op.catch(() => { /* reported by the caller */ });
    return op;
  }
  /** A press that could not open the microphone: said the way a lost one is. */
  private micFailed = (e: unknown) => { log.warn("live", "mic:", e); this.h.onMicLost?.(); };
  private gating() { return !!this.print?.gate && !this.ptt; }
  /** While an ask is open every sentence is its answer, never side talk, and
   *  push-to-talk is never judged. */
  private sideTalkMode() { return this.ptt || this.h.holdBargeIn?.() ? "off" : loadPipelineConfig().sideTalk; }
  /** How this segment sounded and when it came, for the side talk check.
   *  O(n) in its samples (speechStats). */
  private feats(audio: Float32Array, text: string, speaker?: string): Feats {
    const s = speechStatsFast(audio, text);
    const relDb = s.db != null && this.userDb != null ? s.db - this.userDb : null;
    // The running level moves a fifth of the way to each sentence of the user's.
    if (s.db != null && (!speaker || speaker === "you")) this.userDb = this.userDb == null ? s.db : this.userDb + 0.2 * (s.db - this.userDb);
    return {
      relDb, energySd: s.energySd, pitch: s.pitch, pitchSd: s.pitchSd,
      gapS: this.segGap, cut: Number(this.barged || !!this.tentative), change: speaker && this.lastSpeaker ? Number(speaker !== this.lastSpeaker) : null,
      durS: audio.length / 16000, rate: s.rate,
    };
  }

  // Tap the mic stream with an AnalyserNode for a live frequency spectrum. Runs
  // alongside the VAD (a MediaStream feeds many consumers); the analyser isn't
  // connected onward, so nothing is played back (no echo).
  private setupMicSpectrum(stream: MediaStream) {
    try {
      try { this.micSrc?.disconnect(); } catch { /* */ }
      if (!this.specCtx) this.specCtx = new AudioContext();
      const ctx = this.specCtx;
      const a = ctx.createAnalyser();
      a.fftSize = 256;
      a.smoothingTimeConstant = 0.6;
      this.micSrc = ctx.createMediaStreamSource(stream);
      // analyser → muted gain → destination: some engines only process an analyser
      // that's in a path to the destination. Gain 0 → silent (no echo).
      const mute = ctx.createGain();
      mute.gain.value = 0;
      this.micSrc.connect(a);
      a.connect(mute);
      mute.connect(ctx.destination);
      this.micAnalyser = a;
      this.micFreq = new Uint8Array(a.frequencyBinCount);
    } catch { this.micAnalyser = null; /* spectrum is best-effort */ }
  }

  /** Swap the mic mid-call (device change, or a lost one): rebuild the VAD on
   *  whatever `open` opens now, without touching the audio player, so a reply in
   *  progress keeps playing. */
  async reopen() {
    this.clearHold();
    this.pending = null;
    this.streaming = false;
    this.segmentLost();
    this.ring.clear();
    const old = this.vad;
    this.vad = null;
    this.micOps = this.micOps.then(() => old?.destroy()).catch(() => { /* */ });
    await this.start(this.open!);
  }

  // ── user speech ─────────────────────────────────────────────────────────
  private onSpeechStart() {
    // Mute is authoritative, not just a VAD pause: if a start was already in
    // flight when the owner muted, its speech event arrives anyway, and a muted
    // mic must never open a segment. Push to talk is the one deliberate lift.
    if (this.muted && !this.ptt) return;
    this.segment++;
    this.voicedMs = 0;
    this.interimClass = "unknown";
    try { this.vad?.setOptions?.({ redemptionMs: this.turnCfg().redemptionMs }); } catch { /* cadence is a nudge, never a fault */ }
    this.segGap = !this.agentSoundAt ? null : this.player.playing() ? 0 : (performance.now() - this.agentSoundAt) / 1000;
    this.who = null;
    this.passed = 0;
    this.probe = [];
    // The segment opens with the frames before Silero fired, a soft voice's first
    // words among them: the floor they taught while idle is not the room's.
    this.noiseFloor = this.floors[this.floorAt]!;
    // Barge-in: the user talks over the agent — whether it's SPEAKING, or still
    // THINKING/working (e.g. a coding agent running tools or editing). Cancel the
    // in-flight turn AND the agent's execution (the server aborts the turn, which
    // fires ACP session/cancel). The onset grace applies only while speaking, so the
    // agent's own first syllable (echoed through the mic) can't self-trigger.
    const speaking = this.phase === "speaking" || this.player.playing();
    const thinking = this.phase === "thinking";
    // Playback-aware gate: on SPEAKERS the browser's AEC leaks some of the agent's
    // own voice back into the mic. While agent audio is playing, require the mic's
    // smoothed RMS to clear the noise gate scaled UP with the playback level —
    // real speech over the top clears it, residual echo doesn't. Headphones
    // (agentLevel high but zero acoustic leak) still barge instantly because the
    // user's voice is the only mic energy. ponytail: linear 2× scale; tune the
    // factor if speaker echo still self-triggers on some hardware.
    const echoEndedAt = this.player.endedAt?.() ?? 0;
    const echoTail = !speaking && echoEndedAt > 0 && Date.now() - echoEndedAt < ECHO_TAIL_MS;
    const echoSafe = (!speaking && !echoTail) || this.micRms > this.gate() * (1 + 4 * this.player.level());
    const holding = this.h.holdBargeIn?.();
    const barge = !!this.tentative || (((thinking && !speaking) || (speaking && Date.now() - this.speakingStartAt > ONSET_GRACE_MS)) && echoSafe && !holding);
    if (barge && (this.tentative || (this.phase !== "listening" && !this.finalizing))) {
      // A cough or a "mm-hmm" must not end the reply: pause it now, and let the
      // words (the final, or talk past BACKCHANNEL_MAX_MS) decide.
      this.pauseReply();
    } else if (barge) {
      // Over the user's own sentence still being finalized: as before, cut at once.
      this.bargeIn();
    } else if (holding && echoSafe && speaking) {
      // A permission/elicitation modal is open and the user is answering it — stop the
      // agent's question audio LOCALLY so the mic captures a clean answer (no echo/
      // talk-over), but NEVER send a cancel: barging would kill the very ask being
      // answered (that's why holdBargeIn is set). The utterance still finalizes and
      // routes to the modal.
      this.hush();
    } else if (speaking || echoTail) {
      // The agent's own voice leaking back (or its speaker tail right after the
      // last chunk): not a turn. Nothing is heard, sent or cut, and the phase
      // stays on the reply; onSpeechEnd drops the segment.
      this.echo = true;
      return;
    }
    this.hear(barge);
    this.h.onSpeechStart?.();
  }

  /** A segment of the user's to gather: its words, captions and phase. */
  private hear(barge: boolean) {
    this.echo = false;
    this.barged = barge;
    this.hearing = true;
    this.clearHold();
    this.curBuf = []; this.curLen = 0; this.partialMs = 0;
    this.syncAsr();
    this.uttEngine = activeSttEngine();
    this.streaming = !!this.asr?.live;
    if (this.streaming) { this.asr!.reset(); this.asr!.send(this.ring.drain()); }
    this.setPhase("listening");
  }

  private onFrame(frame: Float32Array, speech: boolean) {
    // A muted mic sends nothing, whatever the VAD still delivers: no ASR
    // frames, no captions, no turn. A push-to-talk hold is the one lift.
    if (this.muted && !this.ptt) return;
    if (this.player.playing()) this.agentSoundAt = performance.now();
    if (speech && this.cuePlayer?.playing()) this.cuePlayer.flush(0); // never over the user
    // Mic level for the orb (smoothed RMS).
    let sum = 0; for (let i = 0; i < frame.length; i++) sum += frame[i]! * frame[i]!;
    const rms = Math.sqrt(sum / frame.length);
    this.micRms += (rms - this.micRms) * 0.3;
    // A device just opened gives silent frames while it wakes (150-300 ms here).
    if (this.ptt && !this.holdLive && rms > 0) {
      this.holdLive = true;
      clearTimeout(this.micWaitTimer);
      this.tone("start");
      this.h.onHoldLive?.();
    }
    // Learn the room's ambient noise floor WHILE IDLE (never during the user's own
    // speech), so the reject-gate rises in a loud room / around a TV and stops
    // background chatter tripping a turn — but stays at the fixed floor in a quiet
    // room so a soft talker is still heard. ponytail: a real room needs this
    // calibration; clamp keeps it from ever rising high enough to swallow speech.
    this.floors[this.floorAt] = this.noiseFloor;
    this.floorAt = (this.floorAt + 1) % PRE_SPEECH_FRAMES;
    // Idle includes a voice the voiceprint ignored (echo), and no voice is room noise.
    if (this.phase === "idle" && !this.echo) this.noiseFloor = Math.min(0.03, this.noiseFloor + (rms - this.noiseFloor) * 0.05);
    if (speech && (this.hearing || this.echo)) this.voicedMs += frame.length / 16;
    if (this.gating() && this.who !== "other" && this.passed < GATE_MS.length && (this.hearing || this.echo)) {
      this.probe.push(frame);
      if (this.who !== "asked" && this.voicedMs >= GATE_MS[this.passed]!) void this.checkEarly();
    }
    // With the gate on, the cut waits for the last check, never past twice the limit.
    // With the side talk check on it waits for the words: the reply stays paused
    // meanwhile, and talk to someone else resumes it. The settings are read last: never on every frame.
    if (this.tentative && this.hearing && speech && this.voicedMs > BACKCHANNEL_MAX_MS && this.interimClass !== "backchannel"
      && (!this.gating() || this.passed === GATE_MS.length || this.voicedMs > 2 * BACKCHANNEL_MAX_MS) && this.sideTalkMode() !== "ignore") this.bargeIn();
    if (this.streaming) { this.asr!.send(frame); if (!this.tape) return; }
    else if (this.asr) this.ring.push(frame);
    if (this.phase !== "listening") return;
    this.curBuf.push(frame); this.curLen += frame.length;
    void this.maybePartial();
  }

  /** The voiceprint's verdict on this segment so far, at a GATE_MS mark. Past
   *  the last, the user under the echo check's bar (soft speech over the
   *  agent's voice) barges in; anyone else's segment is ignored at any mark,
   *  and its whole is checked again at its end (recheck). Without a verdict,
   *  nothing changes. */
  private async checkEarly() {
    const seg = this.segment, mic = this.print?.mic ?? "";
    const audio = this.concat(this.probe, this.probe.reduce((n, f) => n + f.length, 0));
    this.who = "asked";
    const v = await verifyVoice(audio, mic, this.voicedMs);
    if (seg !== this.segment || this.who !== "asked" || this.stopped) return;
    this.who = !v || v.you ? "you" : "other";
    this.passed = !v ? GATE_MS.length : this.passed + Number(v.you);
    if (!v) return;
    if (v.you && this.echo && this.passed === GATE_MS.length) {
      const holding = this.h.holdBargeIn?.();
      if (holding) this.hush();
      else if (this.tentative || (this.phase !== "listening" && !this.finalizing)) this.pauseReply();
      else this.bargeIn();
      this.hear(!holding);
      this.streaming = false; // its start is gone from the socket's pre-roll: the final transcribes the whole segment
    } else if (!v.you && this.hearing) this.ignore();
  }

  /** Not the user: the rest of the segment is dropped like the agent's echo,
   *  and a reply it paused, or a thought it interrupted, goes on. */
  private ignore() {
    this.echo = true;
    this.streaming = false;
    this.partialAbort?.abort();
    this.h.onPartial(this.pending ? this.pendingText : "");
    this.segmentLost();
    if (this.phase === "listening") this.setPhase("idle");
    if (this.pending && !this.tentative) this.scheduleHold();
  }

  /** A segment ignored on its first second, checked again on all of it: the
   *  user's after all, it is their turn, and cuts a reply it let go on. */
  private async recheck(audio: Float32Array) {
    const seg = this.segment;
    const v = await verifyVoice(audio, this.print?.mic ?? "", this.voicedMs);
    if (!v?.you || seg !== this.segment || this.hearing || this.stopped) return;
    this.who = "you";
    const cut = !this.h.holdBargeIn?.() && (this.replyOpen || this.player.playing());
    if (cut) this.bargeIn();
    this.barged = cut;
    void this.onSpeechEnd(audio, undefined, v);
  }

  // Reject threshold: the fixed floor, or a margin above the learned room noise
  // (whichever is higher), capped so it can't rise enough to reject real speech.
  private gate(): number { return Math.min(0.03, Math.max(RMS_GATE, this.noiseFloor * 1.6)); }

  // Interim caption while speaking. Whisper only on WebGPU (too slow to be useful
  // on WASM); a native batch engine runs on the agent's CPU, fast either way; a
  // streaming engine sends its own partials while its socket is live. A hold
  // with a tape is captioned from the tape, which has the words before the VAD.
  private async maybePartial() {
    // Over a paused reply the interim still runs, but only to classify the
    // words (semantic barge-in): it is never captioned, and the final STT is
    // spaced behind it by the same partialMs budget as any caption.
    if (!this.captions() || (this.streaming && !this.tape) || this.partialBusy || this.finalizing) return;
    const now = Date.now();
    // Each partial re-transcribes the whole utterance so far, so its cost grows
    // with it: spacing them by twice that cost keeps a long monologue from
    // holding the STT engine flat out, with the final queued behind.
    if (now - this.lastPartialAt < Math.max(PARTIAL_MS, 2 * this.partialMs)) return;
    const tape = this.tape;
    const win = tape ? tape.peek() : this.concat(this.curBuf, this.curLen);
    if (win.length < MIN_UTTER_SAMPLES) return;
    this.lastPartialAt = now;
    this.partialBusy = true;
    const abort = this.partialAbort = new AbortController();
    try {
      if (rmsOf(win) < this.gate()) return;
      const { text } = await stt(win, abort.signal);
      // The browser's Whisper finishes an aborted caption anyway. Its segment has
      // ended, so the final decides: a half-heard laugh read as "have a" must not.
      // A tape's caption stands for as long as its hold does.
      if (text && !abort.signal.aborted && !isJunk(text) && (tape ? this.tape === tape : this.phase === "listening" || !!this.tentative)) this.heardPartial(text);
    } catch { /* best-effort */ }
    finally { this.partialBusy = false; this.partialMs = Date.now() - now; if (this.partialAbort === abort) this.partialAbort = null; }
  }

  private captions() { return this.uttEngine !== "whisper" || hasWebGPU(); }

  /** An interim transcript. Over a paused reply it is classified, never
   *  captioned: a clear interruption cuts now, pure backchannel keeps the
   *  reply paused past the duration cap, anything else waits for the final
   *  (Whisper reads half a laugh as "have a" — no cue, no cut). */
  private heardPartial(shown: string) {
    // A playing video is never interrupting her: its words must not cut or
    // pause the reply. They are buffered when the utterance ends.
    if (this.ambientNow(shown)) return;
    const kind = classifyInterruption(shown, loadPipelineConfig().language);
    this.interimClass = kind;
    if (this.tentative) {
      // Owner rule: three real words over a reply is an interruption ("game")
      // even when they read as a backchannel — cut at once. One or two words
      // only keep the reply paused while the final decides.
      const words = spokenWordCount(shown);
      const ownerReady = this.who !== "other" && (!this.gating() || this.passed === GATE_MS.length || this.who === "you");
      if (words >= 3 && ownerReady && !this.h.holdBargeIn?.() && this.sideTalkMode() !== "ignore") { this.bargeIn(); return; }
      if (kind === "interrupt" && !(this.tentative === "thinking" && isSoftExcuse(shown))
        && !this.h.holdBargeIn?.() && this.sideTalkMode() !== "ignore"
        && ownerReady) this.bargeIn();
      return;
    }
    this.h.onPartial(shown);
  }

  private cueing() { return this.tuning.backchannels ?? loadPipelineConfig().turn.backchannels; }

  /** The listening sounds in voice `v`, rendered once and kept for the call. */
  private async renderCues(v: ReplyVoice) {
    const key = voiceKey(v);
    if (this.cues.has(key)) return;
    this.cues.set(key, []); // under way: a pause meanwhile gets no cue
    const out: { audio: Float32Array; rate: number }[] = [];
    for (const w of LISTENING[v.lang]) {
      try {
        const { audio, sampleRate } = await tts(w, { engine: v.engine, voice: v.voice, speed: v.speed, lang: v.lang, ...(v.guest && { guest: true }) });
        out.push({ audio: audio.map((x) => x * CUE_GAIN), rate: sampleRate });
      } catch { /* a voice that cannot say it gets no cue */ }
    }
    this.cues.set(key, out);
  }

  /** Arm this turn's stall cue: one soft non-word at STALL_MS, only for a turn
   *  that thinks (see stallWorthy). Cancelled by the reply's first delta, a
   *  barge-in, or stop. */
  private armStall(userText = "") {
    this.cancelStall();
    this.stallFired = false;
    this.stallWish = userText;
    if (!stallWorthy(userText, loadPipelineConfig().language)) return;
    this.stallTimer = setTimeout(() => { this.stallTimer = null; void this.playStall(); }, STALL_MS);
  }

  private cancelStall() {
    if (this.stallTimer) { clearTimeout(this.stallTimer); this.stallTimer = null; }
  }

  private async playStall() {
    if (this.stopped || this.replyFed || this.phase !== "thinking" || this.hearing || this.h.holdBargeIn?.() || this.stallFired) { this.cancelStall(); return; }
    this.stallFired = true;
    // In the voice that is about to answer: a guest's pending clone selection
    // when the speaker already changed, else the host's own voice.
    const v = this.replyVoice ?? voiceNow(this.tempo, this.pendingVoice ?? this.speakerVoice), key = voiceKey(v);
    const pool = STALL_LINES[v.lang] ?? STALL_LINES.en;
    // Feeling: a recall or a "what/why/how" turn gets the pondering non-word,
    // an easy question the softer one. Rotation keeps one from coming back twice running.
    const ponder = /\b(?:what|why|how|who|when|did|does|do|remember|recall|ever|before)\b/i.test(this.stallWish);
    const base = ponder ? 0 : 1;
    const line = pool[(base + this.stallN++) % pool.length]!;
    const ck = `${key}|${line}`;
    let c: { audio: Float32Array; rate: number } | null = null;
    if (this.stalls.has(ck)) c = this.stalls.get(ck)!;
    else {
      try {
        const { audio, sampleRate } = await tts(line, { engine: v.engine, voice: v.voice, speed: v.speed, lang: v.lang, ...(v.guest && { guest: true }) });
        c = { audio: audio.map((x) => x * 0.75), rate: sampleRate };
      } catch { c = null; }
      this.stalls.set(ck, c);
    }
    if (!c || this.replyFed || this.hearing || this.phase !== "thinking" || this.stopped) return;
    try { (this.cuePlayer ??= new AudioPlayer()).play(c.audio, 0, c.rate); } catch { /* no audio context: the stall is a nicety, never an error */ }
  }

  /** A listening sound at the pause just held (turn.backchannels), in the voice
   *  the reply will speak in. Never over the user, a reply or an ask, never after
   *  a question, and only once they have talked CUE_AFTER_MS. `heard`: the
   *  turn's samples so far. */
  private cue(text: string, heard: number) {
    if (!this.cueing() || this.ptt || this.hearing || this.replyOpen || this.tentative || this.player.playing() || this.h.holdBargeIn?.()) return;
    const v = voiceNow(this.tempo, this.speakerVoice ?? this.pendingVoice), now = performance.now();
    if (heard < 16 * CUE_AFTER_MS || now - this.cuedAt < CUE_GAP_MS || asksQuestion(text, v.lang)) return;
    const set = this.cues.get(voiceKey(v));
    if (!set) { void this.renderCues(v); return; } // the voice changed: the next pause has it
    if (!set.length) return;
    this.cuedAt = now;
    const c = set[this.cueN++ % set.length]!;
    try { (this.cuePlayer ??= new AudioPlayer()).play(c.audio, 0, c.rate); } catch { /* a listening cue is optional, never a turn failure */ }
  }

  // `final` is the streamed transcript of `audio` alone, when it was streamed;
  // `verdict` the voiceprint's on all of it, when it is known already.
  // `vadEnded`: the VAD's segment ended, not deferred audio replayed while another may be open.
  // `voiced`: the voiced time of `audio`, taken when its segment ended.
  // `overReply`: said over a paused reply. Talk after it can cut the reply before
  // its words are in, and a sound said over the reply is still never a turn.
  private async onSpeechEnd(audio: Float32Array, final?: Promise<Heard>, verdict?: Verdict, vadEnded = true, voiced = this.voicedMs, overReply = !!this.tentative) {
    // The matching half of the mute guard above: a segment that began muted (or
    // a late end from before the pause) is dropped, never transcribed or sent.
    if (this.muted && !this.ptt) {
      if (vadEnded) { this.hearing = false; this.segmentLost(); }
      if (this.phase === "listening") this.setPhase("idle");
      return;
    }
    const seg = this.segment;
    if (vadEnded) {
      if (this.echo) {
        this.echo = false;
        if (this.who === "other") void this.recheck(audio);
        return;
      }
      this.hearing = false;
    }
    // The agent runs one transcription at a time: a caption still queued there
    // would make the final wait for it.
    this.partialAbort?.abort();
    // A segment ended while the previous one is still finalizing (STT + turn detection
    // take real time on CPU/WASM). DON'T drop it — defer and re-process below, or the
    // user's words vanish.
    if (this.finalizing) { this.deferred.push({ audio, final, voiced, over: overReply }); return; }
    let combined = this.pending ? this.concat([this.pending, audio], this.pending.length + audio.length) : audio;
    if (this.tentative && (combined.length < MIN_UTTER_SAMPLES || rmsOf(audio) < this.gate())) { this.resumeReply(); return; }
    // Reject blips and near-silence up front (ambient noise that tripped the VAD) —
    // but during push-to-talk a blip must not throw away what's already held.
    if (combined.length < MIN_UTTER_SAMPLES || rmsOf(audio) < this.gate()) { if (!this.ptt) { this.pending = null; this.h.onPartial(""); } if (this.phase === "listening") this.setPhase("idle"); this.settleGate(); return; }
    this.finalizing = true;
    const perf0 = performance.now();
    try {
      // Transcribe AND ask Smart-Turn (semantic end-of-turn) in parallel. If the
      // turn model isn't loaded, fall back to the VAD's silence endpointing.
      // "silence" turn engine skips Smart-Turn entirely and lets the VAD's trailing
      // silence (redemptionMs) end the turn; "smart-turn" uses the semantic model.
      const turnCfg = this.turnCfg();
      // Talking over the agent is saying something to act on now ("stop, just say
      // hello"), so it gets no mid-thought hold; the turn model would only wait it out.
      const barged = this.barged;
      // While push-to-talk is held, no end-of-turn decision at all: just accumulate
      // and caption — release (endPtt) is the one and only turn boundary.
      const useTurnModel = !this.ptt && !barged && turnModelReady() && turnCfg.engine !== "silence";
      // The voiceprint on the whole segment, more sure than on its first second:
      // its speaker, and whether it may be a turn at all. Push-to-talk is only labelled.
      const gated = this.gating();
      const check = verdict ?? (this.print ? verifyVoice(audio, this.print.mic, voiced) : null);
      const named = Promise.resolve(check).then((v) => v && { v, speaker: v.you ? "you" : `other ${this.others.label(v.embedding)}` });
      // A held thought joins only its own speaker's words: at another voice it goes
      // as a turn of its own first. The gate turns that voice away below instead.
      if (this.pending && this.pendingSpeaker && !this.ptt && !gated) {
        const s = (await named)?.speaker;
        if (s && s !== this.pendingSpeaker) { this.flushPending(true); combined = audio; }
      }
      // A streamed final covers this segment only; a held one is already transcribed.
      const held: Heard = this.pending ? { text: this.pendingText, at: this.pendingAt } : { text: "", at: [] };
      const transcript = final
        ? final.then((h) => joinHeard(held, combined.length - audio.length, h)).catch(() => stt(combined))
        : stt(combined);
      // Side talk is judged on the words while the turn model runs. A "yes" that
      // settles an ask is never side talk either.
      const reply = this.spokenSoFar();
      const mode = this.sideTalkMode();
      let judged: string | undefined;
      const side = mode !== "off"
        ? Promise.all([transcript, named]).then(([h, w]) => {
          const t = h.text.trim();
          if (!t || this.h.answersAsk?.(t)) return false;
          if (loadPipelineConfig().sideTalkLog) judged = crypto.randomUUID();
          const verdict = sideTalk(t, reply, w?.speaker, this.feats(combined, t, w?.speaker), judged ? { id: judged, mode } : undefined);
          // In shadow mode the turn never waits on the verdict: it goes as with the check off.
          return mode === "ignore" && verdict;
        })
        : false;
      // Step-1 instrumentation: time the transcribe leg and the end-of-turn-model
      // leg separately (they run in parallel). Two performance.now calls per
      // turn; the numbers ride the existing perf line, no new telemetry.
      let sttMs = 0;
      let eotMs = 0;
      const [heard, modelComplete, who, aside] = await Promise.all([
        transcript.then((h) => {
          sttMs = performance.now() - perf0;
          return h;
        }),
        (useTurnModel ? turnComplete(combined, turnCfg.threshold) : Promise.resolve(true)).then((v) => {
          eotMs = performance.now() - perf0;
          return v;
        }),
        named,
        side,
      ]);
      const text = heard.text.trim();
      if (this.stopped) return;
      if (seg <= this.dropped) { if (!this.hearing) this.setPhase("idle"); return; }
      // A playing video's soundtrack is ambient, never the person: it must not
      // barge in or cut her reply. Buffer it for the watch pacing and keep going.
      // The enrolled user's own voice is not the video, even over a soundtrack.
      if (this.ambientNow(text, who?.v.you)) {
        if (this.tentative) this.resumeReply();
        this.h.onPartial("");
        if (!isJunk(text)) this.h.onAmbientText?.(text);
        if (!this.hearing && this.phase !== "speaking") this.setPhase("idle");
        return;
      }
      // Someone else's voice never starts a turn, and a reply it paused goes on.
      if (gated && who && !who.v.you) {
        if (this.tentative) { this.resumeReply(); return; }
        this.h.onPartial(this.pending ? this.pendingText : "");
        if (this.pending) this.scheduleHold();
        this.setPhase("idle");
        return;
      }
      const speaker = who?.speaker;
      if (speaker) this.lastSpeaker = speaker;
      if (overReply) {
        if (aside) this.h.onSideTalk?.(text, speaker, judged);
        // Owner rule: from three real words on, the character stops even if the
        // phrase looks like a backchannel ("yeah yeah yeah") or a soft excuse.
        // One or two words remain a pause-and-decide backchannel.
        const enoughWords = spokenWordCount(text) >= 3 && !aside;
        if (enoughWords) {
          if (this.tentative) this.bargeIn();
          if (aside) { this.h.onPartial(""); if (this.phase === "listening") this.setPhase("idle"); return; }
        } else if (aside || isJunk(text) || isBackchannel(text, loadPipelineConfig().language)
          || (this.tentative === "thinking" && isSoftExcuse(text))) {
          if (this.tentative) this.resumeReply();
          else if (!this.hearing && !this.deferred.length) { this.h.onPartial(""); this.setPhase("idle"); }
          return;
        } else if (this.tentative) {
          this.bargeIn();
        }
      }
      const sttEndpointMs = performance.now() - perf0;
      if (this.ptt) {
        // Push-to-talk's turn takes the label judged on the most speech.
        if (!this.pending || voiced > this.speakerVoiced) { this.pendingSpeaker = speaker; this.speakerVoiced = voiced; }
        // A tape's caption already has more than this segment: it stays.
        this.pending = combined; this.pendingText = text; this.pendingAt = heard.at; if (!isJunk(text) && !(this.tape && this.captions())) this.h.onPartial(text); this.setPhase("idle"); return;
      }
      // Drop empties and Whisper's silence-hallucinations so background noise and
      // dead air never fire a turn.
      if (isJunk(text)) { this.pending = null; this.h.onPartial(""); this.setPhase("idle"); return; }
      // Hold through a mid-thought pause (model says "not done", or the words
      // trail off) instead of cutting in — but never longer than the configured
      // hold / 20 s.
      const done = barged || !!this.h.answersAsk?.(text) || (modelComplete && !endsMidThought(text, loadPipelineConfig().language))
        || (!useTurnModel && prosodyComplete(combined)); // a clear terminal falloff ends it even on a trailing filler word
      if (!done && combined.length < 16000 * 20) {
        this.pending = combined;
        this.pendingText = text;
        this.pendingAt = heard.at;
        this.pendingSpeaker = speaker;
        this.speakerVoiced = voiced;
        this.pendingSide = aside;
        this.pendingJudged = judged;
        this.h.onPartial(text);
        this.scheduleHold();
        this.setPhase("idle");
        this.cue(text, combined.length);
        return;
      }
      this.pending = null;
      this.clearHold();
      if (aside) { this.h.onPartial(""); this.setPhase("idle"); this.h.onSideTalk?.(text, speaker, judged); return; }
      // The video's own speech: buffer it for the watch pacing, never a turn.
      // It must not cut her reply or leave the engine in "thinking".
      if (this.ambientNow(text, who?.v.you)) { this.h.onPartial(""); if (this.phase === "listening") this.setPhase("idle"); this.h.onAmbientText?.(text); return; }
      this.cutPlayingReply();
      this.setPhase("thinking");
      this.spokenText = ""; // new turn: clear the previous reply's spoken text
      this.voicing = null;
      this.replyFed = false;
      this.replyVoice = null;
      this.acceptingReply = true; // re-arm: this turn's reply should be voiced
      this.replyOpen = true;
      this.turnSentAt = performance.now();
      perf.turnCommitted(sttEndpointMs, { sttMs, eotMs });
      this.tempoSamples = [...this.tempoSamples.slice(-4), { words: text.split(/\s+/).filter(Boolean).length, voicedMs: voiced }];
      this.tempo = tempoFactor(this.tempoSamples);
      this.armStall(text);
      this.h.onUserText(text, heard.at, speaker, judged);
    } catch {
      // A stalled/failed inference (now time-limited in models.call) must not strand
      // the turn loop — recover to idle and clear the frozen partial caption.
      if (this.stopped) return;
      if (this.tentative) this.bargeIn(); // words unknown over a paused reply: talk always stops the agent
      this.pending = null; this.h.onPartial(""); this.setPhase("idle");
    } finally {
      this.finalizing = false;
      this.settleGate();
      // Speech that arrived mid-finalize: merge it and process as a continuation
      // (onSpeechEnd folds in `pending`, so a mid-thought hold still coalesces).
      if (this.deferred.length) {
        const parts = this.deferred; this.deferred = [];
        const merged = this.concat(parts.map((p) => p.audio), parts.reduce((n, p) => n + p.audio.length, 0));
        let n = 0;
        const starts = parts.map((p) => (n += p.audio.length) - p.audio.length);
        const finals = parts.every((p) => p.final)
          ? Promise.all(parts.map((p) => p.final!)).then((hs) => hs.reduce((a, h, i) => joinHeard(a, starts[i]!, h), { text: "", at: [] }))
          : undefined;
        void this.onSpeechEnd(merged, finals, undefined, false, parts.reduce((n, p) => n + p.voiced, 0), parts.some((p) => p.over));
      }
    }
  }

  private scheduleHold() {
    this.clearHold();
    const holdMs = this.turnCfg().holdMs;
    this.holdTimer = setTimeout(() => this.flushPending(), holdMs);
    this.h.onHold({ until: Date.now() + holdMs });
  }
  /** Send the held mid-thought utterance NOW (hold timer fired, or the user tapped
   *  "send now" / hit Enter instead of waiting it out). `now`: whatever the phase. */
  private flushPending(now = false) {
    // Kept, not sent: mid-segment onSpeechEnd folds it in, a continuation still
    // transcribing already has, and over a spoken line it waits for the engine to go idle.
    if ((this.phase !== "idle" || this.finalizing) && !now) { if (this.pending && this.phase !== "listening") this.scheduleHold(); return; }
    const p = this.pending; const cached: Heard = { text: this.pendingText.trim(), at: this.pendingAt }, speaker = this.pendingSpeaker, judged = this.pendingJudged;
    this.pending = null; this.pendingText = "";
    this.clearHold();
    this.settleGate();
    if (!p) return;
    if (this.pendingSide && cached.text) { this.h.onPartial(""); this.h.onSideTalk?.(cached.text, speaker, judged); return; }
    const commit = (h: Heard) => {
      if (this.stopped) return;
      const text = h.text.trim();
      if (text && !isJunk(text)) {
        if (this.ambientNow(text, speaker === "you")) { this.h.onPartial(""); if (this.phase === "listening") this.setPhase("idle"); this.h.onAmbientText?.(text); return; }
        this.cutPlayingReply(); this.setPhase("thinking"); this.spokenText = ""; this.voicing = null; this.replyFed = false; this.replyVoice = null; this.pendingVoice = null; this.acceptingReply = true; this.replyOpen = true; this.turnSentAt = performance.now(); perf.turnCommitted(0); this.armStall(text); this.h.onUserText(text, h.at, speaker, judged);
      }
      else this.h.onPartial(""); // held fragment came back empty/junk → clear the caption
    };
    // The held audio was already transcribed in onSpeechEnd (that's how we knew it
    // was mid-thought), so reuse that transcript instead of re-running STT here —
    // the auto-send path was paying for a second transcription. Fall back to STT
    // only if for some reason we don't have the cached text.
    if (cached.text) commit(cached);
    else void stt(p).then(commit).catch(() => this.h.onPartial("")); // stalled/failed STT → don't strand the caption
  }
  /** A sentence the side talk check dropped, sent on the user's tap: a turn
   *  like a spoken one, cutting a reply under way, and its logged judgment
   *  (`judged`) corrected. False while the user talks: nothing is sent. */
  sendAside(text: string, speaker?: string, judged?: string): boolean {
    if (!this.openTurn()) return false;
    if (judged) labelJudgment(judged, "to");
    this.h.onUserText(text, [], speaker, judged, true);
    return true;
  }
  /** A turn the user sends by hand (a typed message, a dropped sentence sent
   *  after all): cuts a reply under way and waits on the new one. False while
   *  the user talks: nothing opens. The caller then sends the turn itself.
   *  `userText` arms the stall only if that turn is worth one. */
  openTurn(userText = ""): boolean {
    if (this.stopped || this.phase === "listening" || this.finalizing) return false;
    if (this.replyOpen || this.player.playing()) this.bargeIn();
    this.setPhase("thinking"); this.spokenText = ""; this.voicing = null; this.replyFed = false; this.replyVoice = null; this.pendingVoice = null; this.acceptingReply = true; this.replyOpen = true; this.turnSentAt = performance.now(); perf.turnCommitted(0);
    this.armStall(userText);
    return true;
  }
  /** "Not for you" on the turn the reply under way answers: cut like a barge-in. */
  dropReply() { if (!this.stopped && (this.replyOpen || this.player.playing())) this.bargeIn(); }
  /** Public "send now": commit a held utterance without waiting for the hold
   *  timer. Tapped, it is the user's turn even if it was judged side talk. */
  commitPending() {
    if (!this.pending || this.ptt) return;
    if (this.pendingSide && this.pendingJudged) labelJudgment(this.pendingJudged, "to");
    this.pendingSide = false;
    this.flushPending();
  }
  private clearHold() { if (this.holdTimer) { clearTimeout(this.holdTimer); this.holdTimer = null; this.h.onHold(null); } }

  // ── push-to-talk ────────────────────────────────────────────────────────
  /** Hold-to-talk pressed: barge in if the agent is mid-reply, open the microphone
   *  if a mute or the gate has it shut (shut again on release), tape the hold from
   *  its first frame, and suspend all auto end-of-turn: release is the turn boundary. */
  beginPtt() {
    if (this.ptt || !this.vad) return;
    this.ptt = true;
    this.holdLive = false;
    this.clearHold(); // keep `pending`: PTT continues an already-held thought
    if ((this.tentative || this.phase === "speaking" || this.phase === "thinking" || this.player.playing()) && !this.h.holdBargeIn?.()) this.bargeIn();
    this.listen(true).then(() => this.watchLive(), this.micFailed);
  }
  /** The device is open: if no frame with sound has come by its wait, the hold is silent. */
  private watchLive() {
    if (!this.ptt || this.holdLive) return;
    const label = this.micTrack?.label ?? "", opened = performance.now();
    clearTimeout(this.micWaitTimer);
    this.micWaitTimer = setTimeout(() => {
      // +1: a timer can fire a hair before its wait by the clock the verdict reads.
      if (this.ptt && holdVerdict(label, performance.now() - opened + 1, this.holdLive) === "silent") this.h.onHoldSilent?.();
    }, micWaitMs(label));
  }
  /** Through the chosen speaker, and off the VAD's way: a hold's cues come before its words or after its tape. */
  private tone(which: HoldCue) {
    if (!this.holdCues) return;
    const p = (this.cuePlayer ??= new AudioPlayer());
    p.setSink(this.speakerId);
    p.play(cueTone(which, 24000), 0, 24000);
  }
  setHoldCues(on: boolean) { this.holdCues = on; }
  /** Released: everything accumulated (held segments + the in-flight one) is the turn.
   *  PTT stays "on" until the VAD closes the in-flight segment, so onSpeechEnd files
   *  it into `pending` (the ptt branch) instead of racing an auto end-of-turn. */
  /** `lateMs`: how long ago the key went up. "silent" when no words were heard,
   *  "lost" when words were heard that could not be written down. */
  async endPtt(now = false, lateMs = 0): Promise<HoldEnd> {
    if (!this.ptt) return "heard";
    clearTimeout(this.micWaitTimer);
    if (this.holdLive) this.tone("stop");
    const tape = this.tape?.stop(lateMs);
    this.tape = null;
    // The tape has all of the hold: with the microphone shut between holds, it
    // is let go as soon as the tape has its last frame, not after the VAD's tail.
    const shut = !!tape && (this.gated || this.muted);
    if (shut) this.shutMic(tape);
    // `now`: the release itself says the sentence is over, so the segment ends on
    // the next quiet frame instead of after the usual trailing silence.
    else if (now) this.vad?.setOptions({ redemptionMs: 0 });
    // The user just stopped talking: the VAD ends the segment after redemptionMs of
    // silence, then onSpeechEnd (ptt branch) appends it to `pending`. Bounded wait.
    for (let i = 0; i < 40 && (this.phase === "listening" || this.finalizing); i++) await new Promise((r) => setTimeout(r, 50));
    // A long hold's last segment can take Whisper seconds more to transcribe, and
    // its words are the turn: let go before them, they arrive with no hold to join.
    for (let i = 0; i < 300 && this.finalizing; i++) await new Promise((r) => setTimeout(r, 50));
    if (now && !shut) this.vad?.setOptions({ redemptionMs: this.turnCfg().redemptionMs });
    if (this.stopped) return "heard";
    this.ptt = false;
    const held = this.pending; const cached: Heard = { text: this.pendingText, at: this.pendingAt }, speaker = this.pendingSpeaker;
    this.pending = null;
    if (this.muted) this.listen(false).catch(() => { /* */ }); // the hold is over: restore the mute (or the gate)
    else this.settleGate();
    // The tape has the words said before the VAD caught them, which `pending`
    // lacks, from just before its first speech. Without its VAD, the old loudness rule.
    const taped = await tape;
    const from = taped ? await this.speechFrom(taped) : -1;
    const p = from === null ? (taped && (held || rmsOf(taped) >= this.gate()) ? taped : held) : from >= 0 ? taped!.subarray(from) : held;
    if (!p || p.length < MIN_UTTER_SAMPLES) { this.h.onPartial(""); if (this.phase === "listening") this.setPhase("idle"); return "silent"; }
    const perf0 = performance.now();
    try {
      // `pendingText` is always the transcript of exactly `pending`.
      const heard = p === held && cached.text ? cached : await stt(p);
      const text = heard.text.trim();
      if (this.stopped) return "heard";
      if (isJunk(text)) { this.h.onPartial(""); this.setPhase("idle"); return "silent"; }
      if (this.ambientNow(text, speaker === "you")) { this.h.onPartial(""); this.setPhase("idle"); this.h.onAmbientText?.(text); return "heard"; }
      this.setPhase("thinking");
      this.spokenText = "";
      this.voicing = null;
      this.replyFed = false;
      this.replyVoice = null;
      this.acceptingReply = true;
      this.replyOpen = true;
      this.turnSentAt = performance.now();
      perf.turnCommitted(this.turnSentAt - perf0);
      this.armStall(text);
      this.h.onUserText(text, heard.at, speaker);
    } catch {
      if (this.stopped) return "heard";
      this.h.onPartial("");
      this.setPhase("idle");
      return "lost";
    }
    return "heard";
  }
  /** Where the tape's speech starts (speechFrom), or null when its VAD could not run. */
  private async speechFrom(tape: Float32Array): Promise<number | null> {
    const { model, speechThreshold } = loadPipelineConfig().vad;
    try {
      const vad = await tapeVad(model);
      vad.reset_state();
      return await speechFrom(tape, async (f) => (await vad.process(f)).isSpeech, speechThreshold);
    } catch (e) {
      log.warn("live", "tape VAD:", e);
      return null;
    }
  }
  /** A hold given up, its words dropped: what is said next ends its own turn again. */
  dropPtt() {
    if (!this.ptt) return;
    this.ptt = false;
    clearTimeout(this.micWaitTimer);
    void this.tape?.stop(0);
    this.tape = null;
    this.pending = null;
    this.h.onPartial("");
    // Its segment in progress goes too, or the VAD would end it as a turn of its own.
    if (this.muted || this.gated) this.shutMic();
  }
  /** The hold is over and the microphone shut between holds: the VAD stops at
   *  once, its segment in progress dropped, and the device goes once `tape` has its last frames. */
  private shutMic(tape?: Promise<unknown>) {
    this.streaming = false;
    this.segmentLost();
    this.ring.clear();
    if (this.phase === "listening") this.setPhase("idle");
    this.tapeEnd = tape;
    this.listen(false).catch(() => { /* */ });
  }
  pttActive() { return this.ptt; }
  /**
   * Push to talk, separate from Mute: on, the VAD hears nothing between holds,
   * so no turn starts without the key and talk between holds barges into
   * nothing. A hold lifts it (beginPtt) and its end puts it back. Turned on
   * mid-sentence it waits for that sentence: the switch takes effect from the
   * next utterance. Unmuting never opens a gated mic.
   */
  setGate(on: boolean) {
    this.gated = on;
    if (on) this.settleGate();
    else if (!this.muted && !this.ptt) this.listen(true).catch(this.micFailed);
  }
  /** Closes the gate once nothing is being heard, held or transcribed. */
  private settleGate() {
    if (this.gated && !this.ptt && this.vad && !this.hearing && !this.pending && !this.finalizing && !this.deferred.length) {
      this.listen(false).catch(() => { /* */ });
      if (this.phase === "listening") this.setPhase("idle");
    }
  }

  // ── agent reply → speech ───────────────────────────────────────────────
  feedAgentDelta(text: string) {
    if (!this.acceptingReply) return; // interrupted reply's straggler deltas — don't voice them
    this.cancelStall();
    this.replyFed = true;
    this.replyOpen = true;
    perf.firstToken(); // no-op after the first delta of a turn
    if (!this.replyVoice) { this.captureReply = nextCaptureReply(); this.captureChunks = 0; this.openingDue = true; }
    const v = this.replyVoice ??= voiceNow(this.tempo, this.pendingVoice ?? this.speakerVoice);
    this.pendingVoice = null;
    for (const s of this.chunker.push(text, v.lang)) this.enqueueSpeak(s, this.epoch, v);
    this.feed();
  }
  /** Voice the held reply text if the audio ahead is about to run out, else check
   *  again when it will be. Before a voice is timed, it goes at once. O(chunks queued). */
  private feed() {
    clearTimeout(this.feedTimer);
    const v = this.replyVoice;
    if (!v || !this.chunker.held()) return;
    // Under 0.1 s it goes now: while the voice is paused its queue does not drain,
    // and a check that close would only spin.
    const slack = this.slack(v, 0);
    if (slack > 0.1) this.feedTimer = setTimeout(() => this.feed(), slack * 1000);
    else for (const s of this.chunker.take(v.lang)) this.enqueueSpeak(s, this.epoch, v);
  }
  /** Seconds the voice can wait before the held text and `extra` more characters
   *  must be on their way to synthesis; 0 before `v` is timed. O(chunks queued). */
  private slack(v: ReplyVoice, extra: number): number {
    const pace = this.paces.get(voiceKey(v));
    let ahead = this.player.ahead(), todo = this.chunker.held() + extra;
    for (const j of this.synthing) { ahead += j.sec; todo += j.chars; }
    return pace ? ahead - FEED_MARGIN * pace.synth * todo - FEED_FLOOR_S : 0;
  }
  /** A question the reply now waits on (a permission ask, an elicitation): all
   *  of it voiced now, never its last sentence held for text that comes only
   *  after the answer. */
  ask(text: string) {
    this.feedAgentDelta(text);
    this.endAgentStep();
  }
  /** A tool is about to run: voice everything said so far now. Held for the
   *  length bar, its tail spoke only after the tool, cut off mid-sentence. */
  endAgentStep() {
    if (!this.acceptingReply) return;
    const said = this.chunker.flush();
    if (said) this.enqueueSpeak(said, this.epoch, this.replyVoice ?? voiceNow(this.tempo));
    this.openingDue = true;
  }
  endAgentTurn() {
    this.cancelStall();
    if (!this.acceptingReply) return; // the barged reply's `done` — no tail to flush/voice
    const tail = this.chunker.flush();
    if (tail) this.enqueueSpeak(tail, this.epoch, this.replyVoice ?? voiceNow(this.tempo));
    this.waiting = null; // the next reply's first line never joins this one's last
    this.replyVoice = null;
    this.replyOpen = false;
    // When the TTS chain drains and audio finishes, drop back to idle.
    const ep = this.epoch;
    void this.ttsChain.then(() => {
      if (this.epoch === ep && this.phase === "speaking") this.waitDrainThenIdle(ep);
      if (this.epoch === ep && this.phase === "thinking") this.setPhase("idle");
      // A reply that spoke nothing (empty, dropped, TTS failure/offline) never
      // entered "speaking"; release the pause this turn acquired instead of
      // leaving the video frozen until the watchdog fires.
      if (this.epoch === ep && !this.mediaSpoke && !this.player.playing()) this.releaseMedia(false);
    });
  }
  /** Once the voice goes quiet: idle after the reply, or thinking while it waits on
   *  an ask, which surfaces show as waiting for the user. */
  private waitDrainThenIdle(ep: number) {
    const check = () => {
      if (this.epoch !== ep || (this.replyOpen && !this.h.holdBargeIn?.())) return;
      if (this.player.playing()) { setTimeout(check, 120); return; }
      if (this.phase === "speaking") this.setPhase(this.replyOpen ? "thinking" : "idle");
    };
    check();
  }

  /** Pause background video once for this speech burst and wait for it to land. */
  private async holdMediaForSpeech(epoch: number): Promise<boolean> {
    if (this.mediaHeld) return true;
    this.mediaHeld = true;
    this.mediaSpoke = false;
    this.mediaHeldAt = performance.now();
    this.mediaAudioAt = this.mediaHeldAt;
    this.armMediaWatchdog();
    try { await this.h.beforeSpeak?.(); } catch { /* best-effort */ }
    if (this.stopped || this.epoch !== epoch) return false;
    // The video is paused now. Any mic audio that was already being captured
    // before/during the pause is the video's own sound (watching together), not
    // the user interrupting: drop its segment so its late final transcript
    // cannot barge in and cut this reply short. Speech begun after the pause
    // gets a newer segment id and still interrupts normally.
    this.dropped = Math.max(this.dropped, this.segment);
    return true;
  }

  /** The mic hears a playing video, not the person: route it to watching.
   *  The surface sees the words too, so a line addressed to her still counts. */
  private ambientNow(text: string, isUser?: boolean): boolean {
    try { return this.h.ambient?.(text, isUser) === true; } catch { return false; }
  }

  // A pause is a debt: if no audio plays for a while after acquiring it (a
  // reply that never arrives, a turn stuck waiting), resume anyway instead of
  // leaving the person's video frozen until the next turn happens to release.
  private armMediaWatchdog(): void {
    if (this.mediaWatchdog) return;
    const tick = () => {
      this.mediaWatchdog = null;
      if (this.stopped || !this.mediaHeld) return;
      const now = performance.now();
      if (this.player.playing()) this.mediaAudioAt = now;
      if (now - Math.max(this.mediaHeldAt, this.mediaAudioAt) >= MEDIA_HOLD_MAX_MS) { this.releaseMedia(false); return; }
      this.mediaWatchdog = setTimeout(tick, 1000);
    };
    this.mediaWatchdog = setTimeout(tick, 1000);
  }

  /** Resume background video (if we paused it) when speech stops or the call ends. */
  private releaseMedia(immediate = false): void {
    if (!this.mediaHeld) return;
    this.mediaHeld = false;
    this.mediaSpoke = false;
    if (this.mediaWatchdog) { clearTimeout(this.mediaWatchdog); this.mediaWatchdog = null; }
    try { this.h.afterSpeak?.(immediate); } catch { /* best-effort */ }
  }

  private enqueueSpeak(sentence: string, epoch: number, v: ReplyVoice, outOfBand = false) {
    if (this.stopped) return;
    const audioPerChar = this.paces.get(voiceKey(v))?.audio ?? 0;
    // A chunk whose synthesis has not begun takes this one too, where the two fit
    // one chunk and the voice can wait for the longer synthesis: a short line
    // (a reply's last, the one before a tool) is not voiced alone.
    const w = this.waiting, joined = !outOfBand && w?.epoch === epoch ? joinChunks(w.text, sentence, v.lang) : null;
    if (w && joined && this.slack(v, sentence.length) > 0) {
      Object.assign(w, { text: joined, chars: joined.length, sec: w.sec + sentence.length * audioPerChar });
      if (this.replyOpen && this.h.holdBargeIn?.()) void this.ttsChain.then(() => this.waitDrainThenIdle(epoch));
      return;
    }
    const reply = this.captureReply, chunk = this.captureChunks++;
    const job: Job = { text: sentence, epoch, chars: sentence.length, sec: sentence.length * audioPerChar };
    this.synthing.add(job);
    this.waiting = outOfBand || this.openingDue ? null : job;
    if (!outOfBand) this.openingDue = false;
    this.ttsChain = this.ttsChain.then(async () => {
      if (this.waiting === job) this.waiting = null;
      if (this.epoch !== epoch) return; // barged-in → drop stale speech
      // The caption shows `spoken`, as the model wrote it; the voice says `said`.
      const spoken = stripMarkdown(job.text);
      if (!spoken) return;
      // Pause the video before any audio for this speech burst; a barge-in or
      // hang-up during the pause is handled by hush()/stop() releasing it.
      if (!(await this.holdMediaForSpeech(epoch))) return;
      const { said, from } = normalizeAligned(spoken, v.lang, v.lexicon);
      const abort = new AbortController();
      this.ttsAbort = abort;
      // Each word's onset: paced by an estimate, then placed on each piece's
      // audio once all of it is in (timing.ts).
      const words = spokenWords(spoken, said, from);
      const estimate = (i: number) => estimateSpeechMs(said.slice(i), v.family, v.speed, v.lang);
      let at = paceWords(words, estimate(0)), shownAs = 0;
      // A streaming engine hands over the sentence in pieces; the chain still waits
      // for all of them, so sentences play in order while the next one synthesizes
      // under the current one's playback.
      let samples = 0, rate = 24000, first = true, end = 0, pieces = 0, wrote = false;
      try {
        for (const piece of speechPieces(said, v.lang)) {
          if (this.epoch !== epoch || abort.signal.aborted) break;
          const pieceNo = pieces++, askedAt = Date.now();
          const start = said.indexOf(piece, end), heard: Float32Array[] = [], before = samples;
          end = start + piece.length;
          await ttsStream(piece, { engine: v.engine, voice: v.voice, speed: v.speed, lang: v.lang, ...(v.guest && { guest: true }) }, (audio, sampleRate, source) => {
            if (this.epoch !== epoch) return;
            this.mediaSpoke = true;
            samples += audio.length; rate = sampleRate;
            job.sec = Math.max(0, job.sec - audio.length / sampleRate);
            heard.push(audio);
            // Over the user's sentence the phase stays listening, which is what keeps
            // gathering their words; setPhase hands it over when the sentence ends.
            if (this.phase !== "speaking" && this.phase !== "listening") {
              this.speakingStartAt = Date.now(); this.setPhase("speaking");
              if (this.turnSentAt) { this.turnSentAt = 0; perf.firstAudio(); }
            }
            // Show the caption for THIS sentence when its first piece actually starts
            // playing (not now, when it was synthesized: synth runs ahead of the voice),
            // so the subtitle reads out only the words being spoken right now.
            const onStart = first ? () => {
              if (this.epoch !== epoch) return;
              // Out-of-band lines (say(): errors, reminders) are VOICED but are not the
              // model's reply: keep them out of `spokenText` (barge-in cutoff) and out of
              // onAgentText (which the client persists into the transcript), or they get
              // saved as if the assistant said them and contaminate the cutoff.
              if (outOfBand) return;
              // Accumulate ONLY as each sentence actually begins playing, so on barge-in
              // `spokenText` is exactly what was voiced, and the unspoken (still-queued)
              // tail is excluded from the saved history.
              const onsets = captionOnsets(spoken, words, at);
              this.voicing = { before: this.spokenText, text: spoken, at: onsets, t0: performance.now(), lag: 0, total: 0 };
              this.spokenText += (this.spokenText ? " " : "") + spoken;
              shownAs = ++this.captionSeq;
              this.h.onAgentText(spoken, onsets, 0);
            } : undefined;
            first = false;
            const played = this.player.play(audio, epoch, sampleRate, onStart);
            capturePart({ reply, chunk, piece: pieceNo, epoch, outOfBand, said: piece, spoken, askedAt, sampleRate, source,
              voice: { engine: v.engine, family: v.family, voice: v.voice, speed: v.speed, lang: v.lang } }, audio, played);
          }, abort.signal);
          if (this.epoch !== epoch || abort.signal.aborted) continue;
          if (!heard.length) {
            // Nothing was voiced for this piece (the synth failed or the engine
            // hung). The words must not vanish with the audio: the transcript is
            // filled FROM the voice, so without this the reply is generated,
            // saved, and never seen or heard. One sentence, no audio.
            if (!outOfBand) {
              wrote = true;
              this.spokenText += (this.spokenText ? " " : "") + piece;
              this.h.onAgentText(piece, captionOnsets(piece, words, at), 0);
            }
            continue;
          }
          const key = voiceKey(v), old = this.paces.get(key), synth = (Date.now() - askedAt) / 1000 / piece.length, audio = (samples - before) / rate / piece.length;
          if (old) this.paces.set(key, { synth: old.synth + PACE_WEIGHT * (synth - old.synth), audio: old.audio + PACE_WEIGHT * (audio - old.audio) });
          else if (this.warmed.has(key)) this.paces.set(key, { synth, audio });
          else this.warmed.add(key);
          const i0 = words.filter((w) => w.start < start).length, i1 = words.filter((w) => w.start < end).length;
          const pcm = new Float32Array(samples - before);
          heard.reduce((o, a) => (pcm.set(a, o), o + a.length), 0);
          at = [
            ...at.slice(0, i0),
            ...placeWords(words.slice(i0, i1), pcm, rate).map((t) => t + (before / rate) * 1000),
            ...paceWords(words.slice(i1), estimate(end)).map((t) => t + (samples / rate) * 1000),
          ];
          if (shownAs && shownAs === this.captionSeq) {
            const onsets = captionOnsets(spoken, words, at);
            if (this.voicing) { this.voicing.at = onsets; this.voicing.total = (samples / rate) * 1000; this.h.onAgentTiming?.(this.shownAt(this.voicing), this.voicing.total); }
          }
        }
        // No voice speaks the language: the words still reach the caption and transcript.
        if (first && !wrote && !outOfBand && this.epoch === epoch && !abort.signal.aborted) {
          this.voicing = null;
          this.spokenText += (this.spokenText ? " " : "") + spoken;
          this.h.onAgentText(spoken, captionOnsets(spoken, words, at), 0);
        }
      } finally {
        if (this.ttsAbort === abort) this.ttsAbort = null;
      }
    }).catch((e) => { log.warn("live", "TTS failed:", e?.message ?? e); }).finally(() => this.synthing.delete(job));
    // An ask's question: once it is voiced, the reply waits on the user.
    if (this.replyOpen && this.h.holdBargeIn?.()) void this.ttsChain.then(() => this.waitDrainThenIdle(epoch));
  }

  /** Speak a short out-of-band line (e.g. an agent failure) through the same
   *  TTS chain — voice-first users hear problems, not just see banners. */
  say(text: string) {
    const t = text.trim();
    if (!t) return;
    // In the reply's voice when it lands mid-reply — and in the pending or
    // current speaker's voice when no reply has formed yet, so an out-of-band
    // line never speaks in the global clone's voice under the character's name.
    const voice = this.replyVoice ?? voiceNow(this.tempo, this.pendingVoice ?? this.speakerVoice);
    this.enqueueSpeak(t, this.epoch, voice, true /* out-of-band: voice it, don't persist it */);
    // Outside a reply no endAgentTurn follows to end the "speaking" this line starts.
    if (!this.replyOpen) { const ep = this.epoch; void this.ttsChain.then(() => this.waitDrainThenIdle(ep)); }
  }

  /** A line from outside the conversation, like a reminder going off. Said once
   *  the reply under way has ended, after its last words, and never while the
   *  user is talking or being transcribed. Those ends arrive by different paths,
   *  so a held line looks again every ANNOUNCE_POLL_MS rather than hooking each. */
  announce(text: string) {
    const t = text.trim();
    if (!t) return;
    this.announcing.push(t);
    this.sayAnnounced();
  }
  private sayAnnounced() {
    clearTimeout(this.announceTimer);
    if (this.stopped || !this.announcing.length) return;
    if (this.replyOpen || this.hearing || this.finalizing || this.deferred.length || this.tentative) {
      this.announceTimer = setTimeout(() => this.sayAnnounced(), ANNOUNCE_POLL_MS);
      return;
    }
    for (const line of this.announcing.splice(0)) this.say(line);
  }

  // Stop the agent's LOCAL audio without telling the server (no cancel). Used to
  // silence a modal's spoken question the instant the user answers it. Does NOT set
  // acceptingReply=false: the turn CONTINUES after the modal answer, so its follow-up
  // speech must still be voiced (that flag is barge-in only).
  private hush() {
    this.epoch++;
    this.ttsAbort?.abort();
    this.player.flush(this.epoch);
    this.chunker.flush();
    clearTimeout(this.feedTimer);
    this.synthing.clear();
    this.replyVoice = null;
    // The new epoch strands the drain that would have idled a speaking or thinking reply.
    if (this.phase !== "listening") this.setPhase("idle");
    // A barge-in while listening leaves the hold in place: the video stays paused
    // through the user's turn and the reply that follows, and setPhase("idle")
    // releases it when the next speech burst ends.
    // A paused reply is now cut: the surface still shows the phase it paused in.
    if (this.tentative) { this.tentative = null; this.h.onPhase(this.phase); }
  }

  private pauseReply() {
    if (this.tentative) return;
    this.tentative = this.phase;
    this.pausedAt = performance.now();
    this.player.hold();
    if (this.voicing) this.h.onAgentTiming?.(this.shownAt(this.voicing), this.voicing.total); // the caption waits with the voice
  }

  /** Nothing in the paused-over sound asked the agent to stop: go on from the
   *  same sample, in the same phase, the segment dropped. A later segment still
   *  being heard or transcribed decides instead. */
  private resumeReply() {
    if (this.hearing || this.deferred.length) return;
    const shown = this.tentative!;
    this.tentative = null;
    this.phase = shown; // never reported as listening
    if (this.voicing) { this.voicing.lag += performance.now() - this.pausedAt; this.h.onAgentTiming?.(this.shownAt(this.voicing), this.voicing.total); }
    this.player.release();
    const playing = this.player.playing();
    if (playing) this.speakingStartAt = Date.now(); // its first syllable back is echo, as at the reply's start
    this.setPhase(playing ? "speaking" : this.replyOpen ? shown : "idle");
    if (playing && !this.replyOpen) this.waitDrainThenIdle(this.epoch);
  }

  /** The segment ended without a verdict (a misfire, a mute, a new mic). */
  private segmentLost() {
    this.segment++; // a voiceprint verdict still on its way finds no segment to act on
    this.hearing = false;
    if (this.tentative && !this.finalizing) this.resumeReply();
  }

  /** `v.at` as voiced: shifted by its pauses, and while paused, the words not yet
   *  heard held off (Infinity) so the caption does not run on without the voice. */
  private shownAt(v: NonNullable<VoiceEngine["voicing"]>): number[] {
    const heard = this.tentative ? this.pausedAt - v.t0 - v.lag : Infinity;
    return v.at.map((t) => (t <= heard ? t + v.lag : Infinity));
  }

  private bargeIn() {
    this.cancelStall();
    this.h.onBargeIn(this.cutReply());
  }

  /** A turn committed while a reply plays: that reply began after the words were
   *  spoken (a slow transcription), so nothing cut it yet. Cut as a barge-in would. */
  private cutPlayingReply() {
    if (this.phase === "speaking" || this.player.playing()) this.bargeIn();
  }

  /** Video audio that was intercepted as ambient, not sent to the model: drop
   *  the thinking state its utterance opened and hand the floor back. */
  absorbAmbientTurn(): void {
    if (this.stopped) return;
    this.cancelStall();
    this.replyOpen = false;
    this.replyVoice = null;
    this.pendingVoice = null;
    this.acceptingReply = true;
    if (this.phase === "thinking") this.setPhase("idle");
  }

  /** Silence the reply and drop the rest of it, returning what was actually
   *  voiced. Barge-in, a Stop button and hanging up are the same cut. */
  cutReply(): string | undefined {
    const spoken = this.spokenSoFar();
    this.acceptingReply = false; // ignore the interrupted reply's remaining deltas until the next turn
    this.replyOpen = false;
    this.hush();
    return this.replyFed ? spoken : undefined;
  }

  /** The reply as voiced by now: whole sentences, then the words of the playing
   *  one begun by now, as its caption reveals them. O(length of that sentence). */
  private spokenSoFar(): string {
    const v = this.voicing;
    if (!v) return this.spokenText.trim();
    const heard = heardText(v.text, this.shownAt(v), performance.now() - v.t0);
    return (v.before ? `${v.before} ${heard}` : heard).trim();
  }

  // ── helpers / lifecycle ────────────────────────────────────────────────
  private concat(parts: Float32Array[], total: number): Float32Array {
    const out = new Float32Array(total); let off = 0;
    for (const p of parts) { out.set(p, off); off += p.length; }
    return out;
  }
  /** Where the turn loop is now. onPhase reports only changes, so a surface that
   *  set its own phase meanwhile reads this to get back in step. */
  currentPhase() { return this.phase; }
  /** Epoch ms our own playback last ended — sent with the next user turn so
   *  the server can drop speaker echo ("yeah" heard back as "bye"). */
  ownAudioEndedAt() { return this.player.endedAt(); }
  private setPhase(p: EnginePhase) {
    // A line that began over the user's sentence takes over when the sentence ends;
    // its reply's end, or its own, found the phase on listening and idled nothing.
    const handover = p === "idle" && this.phase === "listening" && this.player.playing();
    if (handover) p = "speaking";
    const wasSpeaking = this.phase === "speaking";
    if (p !== this.phase) { this.phase = p; if (!this.tentative) this.h.onPhase(p); }
    // Resume only when the speech is really over and the machine is quiet.
    // NOT on a transition to "listening": that includes a tentative barge-in
    // (pauseReply sets tentative, then hear() reports listening while the reply
    // is merely paused). Resuming there starts the video over her mid-line, and
    // the video's own voice then barges her out. Also keep it paused while a
    // user turn is being answered ("thinking" without wasSpeaking).
    const quiet = p === "idle" || (wasSpeaking && p === "thinking");
    if (quiet && this.mediaHeld && !this.tentative && !this.player.playing()) this.releaseMedia(false);
    if (handover && !this.replyOpen) this.waitDrainThenIdle(this.epoch);
  }

  /** What was heard up to now goes nowhere, a sentence still being said or
   *  transcribed included; what is said after it is heard as ever. */
  discard() {
    void this.tape?.stop(0);
    this.tape = null;
    this.dropped = this.segment;
    this.clearHold();
    this.pending = null;
    this.deferred = [];
  }

  /** Mute (manual / hands-free toggle): pause listening; a held pending is dropped. */
  setMuted(muted: boolean) {
    this.muted = muted;
    if (!this.vad) return;
    if (muted) {
      this.clearHold();
      this.pending = null;
      this.streaming = false;
      this.segmentLost();
      this.ring.clear();
      // Whatever the streaming engine already holds is dropped server-side too,
      // or its partials would keep arriving for a mic that is shut.
      this.asr?.reset();
      this.micRms = 0;
      this.listen(false).catch(() => { /* */ });
      if (this.phase === "listening") this.setPhase("idle");
    }
    else if (!this.gated || this.ptt) this.listen(true).catch(this.micFailed);
  }

  micLevel() { return this.micRms; }
  agentLevel() { return this.player.level(); }
  setSpeaker(id: string) { this.speakerId = id; this.player.setSink(id); this.cuePlayer?.setSink(id); }
  /** N octave-band magnitudes (0..1) of YOUR voice — a real spectrum for the orb. */
  micBands(n = 5): number[] {
    if (!this.micAnalyser || !this.micFreq) return new Array(n).fill(0);
    this.micAnalyser.getByteFrequencyData(this.micFreq as Uint8Array<ArrayBuffer>);
    return octaveBands(this.micFreq, n);
  }
  /** Same, for the agent's voice while it speaks. */
  agentBands(n = 5): number[] { return this.player.agentBands(n); }

  stop() {
    this.stopped = true;
    this.cancelStall();
    this.deferred = [];
    clearInterval(this.keepWarm);
    clearTimeout(this.feedTimer);
    clearTimeout(this.announceTimer);
    clearTimeout(this.micWaitTimer);
    this.clearHold();
    this.ptt = false;
    void this.tape?.stop(0);
    this.tape = null;
    this.epoch++;
    this.ttsAbort?.abort();
    this.partialAbort?.abort();
    this.micTrack?.removeEventListener("ended", this.onMicEnded);
    this.micTrack = null;
    this.asr?.close();
    this.asr = null;
    this.streaming = false;
    // After any open in flight: destroy pauses the VAD, which stops its stream.
    const vad = this.vad;
    this.vad = null;
    this.micOps = this.micOps.then(() => vad?.destroy()).catch(() => { /* */ })
      .then(() => { this.stream?.getTracks().forEach((t) => t.stop()); this.stream = null; });
    try { this.micSrc?.disconnect(); } catch { /* */ }
    try { void this.specCtx?.close(); } catch { /* */ }
    this.micSrc = null; this.micAnalyser = null; this.micFreq = null; this.specCtx = null;
    this.releaseMedia(true);
    this.player.close();
    this.cuePlayer?.close();
  }
}
