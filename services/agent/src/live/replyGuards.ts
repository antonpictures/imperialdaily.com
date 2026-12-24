// Deterministic checks on what a brain says, applied before it is spoken or
// stored. The prompt asks for variety and brevity; a small local model ignores
// it ("Yeah, you're right -" three turns running, a swimwear description three
// times, a stage direction read aloud). These patterns are enforced here.

/** How many past turn openers are remembered. */
const OPENERS_KEPT = 5;
/** Sentences allowed in one step; more when the person asked for detail. */
const SHORT = 3;
const LONG = 5;

const normalize = (s: string): string =>
  s.toLowerCase().replace(/[^\p{L}\p{N}\s']/gu, " ").replace(/\s+/g, " ").trim();

/** The first three words: what makes two openers "the same way". Sight
 *  announcements count as one opener whatever follows them ("I see her…",
 *  "I can see the…"): the wording after it differs, the tic does not. */
export const openerKey = (s: string): string => {
  const n = normalize(s);
  if (/^(?:i can see|i see|i'?m seeing)\b/.test(n)) return "i see";
  return n.split(" ").slice(0, 3).join(" ");
};

/** A request that expects a long answer, so the voice budget relaxes. */
export const asksForDetail = (text: string): boolean =>
  text.length > 240 || /\b(explain|in detail|more about|elaborate|walk me through|step by step|why (?:does|do|did|is)|how (?:does|do|did) .{5,})\b/i.test(text);

/** A request for the clock, where repeating the time is the answer, not an echo. */
export const asksForTime = (text: string): boolean =>
  /\b(?:what|which)\s+(?:time|date|day)\b|\btime is it\b|\btoday'?s date\b|\bwhat day\b/i.test(text);

/** "around us all around us" → "around us". Two or more words, never "very very". */
export function collapseRepeat(s: string): string {
  let prev = "";
  let out = s;
  for (let i = 0; i < 3 && out !== prev; i++) {
    prev = out;
    out = out.replace(/\b((?:\w+\s+){1,2}\w+)\s+\1\b/gi, "$1");
    // "around us all around us": two words, one short filler, then the same two.
    out = out.replace(/\b((?:\w+\s+)\w+)\s+\w{1,5}\s+\1\b/gi, "$1");
    // A model that repeats a whole sentence back-to-back, sometimes without
    // even a space after the full stop ("…homework.Asking if…").
    out = out.replace(/([^.!?\n]{12,}[.!?])\s*\1/gi, "$1");
  }
  return out;
}

import type { Mood } from "@companion/shared";

/** A leading mood tag: shown by the orb, never spoken or stored. */
const MOOD_TAG = /^\s*\[(warm|playful|serious|curious|tired|excited)\]\s*/i;
const MOOD_MAYBE = /^\s*\[[a-z]{0,9}$/i;

/** A sentence that is pure instruction-handling: obeying a rule out loud
 * ("I won't mention the time", "I'll only use that for calculations") instead
 * of saying anything. Dropped whole; content sentences never match these —
 * each pattern needs the policy object (time/that/it) beside the verb. */
const META_SENTENCE: readonly RegExp[] = [
  /\bwon'?t (?:mention|read|say|bring up)\b[^.]{0,60}\b(?:time|clock|date|that|it)\b/i,
  /\b(?:will not|never) (?:mention|read out|say|repeat)\b[^.]{0,60}\b(?:time|clock|date|that|it)\b/i,
  /\bread it out unless\b/i,
  /\buse (?:that|the) time only\b/i,
  /\buse (?:it|that) (?:for|to) (?:work out|calculate|figure out)\b/i,
  /\bwork out (?:the )?times?\b[^.]{0,40}\bmention/i,
  /\bkeep (?:that|it) in (?:mind|the background)\b/i,
  /\bi'?ll keep (?:that|it) in mind\b/i,
  /\bremember that time is\b/i,
  /\bfor (?:calculations?|scheduling) only\b/i,
  /\bi'?ll follow (?:that|the|your) (?:instruction|rule|guideline|lead)\b/i,
  /\bwon'?t bring (?:that|it) up again\b/i,
  /\bnot going to (?:mention|read|say)\b[^.]{0,50}\b(?:time|clock|date|that|it)\b/i,
  // The persona layer itself, read back: the model narrating how it was told to
  // behave ("me to adopt the persona of Ioan… The instruction") instead of
  // answering as them. Never ordinary speech.
  /\b(?:adopt|assume|take on)\s+(?:the\s+)?persona\b/i,
  /\banswering (?:this|the) (?:one )?reply as\b/i,
  /\b(?:stay|staying) in character for this reply\b/i,
  /^(?:the|that) instruction[.!]?$/i,
  // Identity disclaimers from a small model that forgot its character card.
  /\b(?:i'?m|i am)\s+(?:just|only|merely)\s+(?:a\s+|an\s+)?(?:computer|program|ai|language model|chatbot|bot|assistant)\b(?!\s+(?:guy|nerd|geek|person|user|scientist|engineer|programmer|hobbyist|lover|kid|fan|manager))/i,
  /\b(?:i'?m|i am)\s+(?:just\s+)?(?:a\s+|an\s+)?(?:chatbot|ai assistant)\b/i,
  /\bas an (?:ai|language model|ai assistant)\b/i,
];
/** A bare acknowledgment sentence: dropped only when a meta sentence follows,
 *  or when the sentence right after it opens with the same word ("Yeah. Yeah,
 *  that's very instagram." — the first Yeah adds nothing). */
const BARE_ACK = /^(understood|got it|okay|ok|noted|right|sure|fine|alright|yeah|yep|yup|yes|aha|oh|oops|hmm|mm)[.!]?$/i;
/** The sentence's first word, lowercased: what "opens with the same word" compares. */
const firstWord = (s: string): string => normalize(s).split(" ").filter(Boolean)[0] ?? "";
/** Both short and word-for-word the same: "Right. Right." said twice. */
const sameShortSentence = (a: string, b: string): boolean => {
  const w = (s: string) => normalize(s).split(" ").filter(Boolean);
  const wa = w(a), wb = w(b);
  return wa.length > 0 && wa.length <= 5 && wa.length === wb.length && wa.join(" ") === wb.join(" ");
};
/** A partial sentence that could still become meta: hold, don't emit yet. */
const META_MAYBE = /\b(won'?t|will not|never|read it out|use that time|keep (?:that|it) in mind|follow that|work out times?|as you asked|instructed)\b/i;

export const isMetaSentence = (sentence: string): boolean => {
  const s = sentence.trim();
  return META_SENTENCE.some((re) => re.test(s));
};

/** The subset of meta lines that is an identity disclaimer, droppable even
 *  mid-reply (not only as a lead): a small model forgetting its character. */
const IDENTITY_DISCLAIMER =
  /\b(?:i'?m|i am)\s+(?:just|only|merely)\s+(?:a\s+|an\s+)?(?:computer|program|ai|language model|chatbot|bot|assistant)\b(?!\s+(?:guy|nerd|geek|person|user|scientist|engineer|programmer|hobbyist|lover|kid|fan|manager))|\b(?:i'?m|i am)\s+(?:just\s+)?(?:a\s+|an\s+)?(?:chatbot|ai assistant)\b|\bas an (?:ai|language model|ai assistant)\b/i;
export const isIdentityDisclaimer = (sentence: string): boolean => IDENTITY_DISCLAIMER.test(sentence.trim());

/** A reply that claims or announces a computer action (past, present or
 *  future tense) with no tool receipt behind it this turn. */
const ACTION_CLAIM =
  /\b(?:i(?:'m| am|'ll| will|'ve| have)?|let me)\s+(?:now\s+)?(?:delet(?:e|ed|ing)|mov(?:e|ed|ing)|creat(?:e|ed|ing)|writ(?:e|ten|ing)|open(?:ed|ing)?|sav(?:e|ed|ing)|send(?:ing|t)?|schedul(?:e|ed|ing)|updat(?:e|ed|ing)|renam(?:e|ed|ing)|remov(?:e|ed|ing)|run(?:ning)?)\b/i;
/** "Done — …", "it's now in the trash", "the folder has been moved". */
const DONE_SHAPE =
  /(?:^|[.!?]\s+)done\b|\b(?:is|are|was|were|has been|have been) (?:now )?(?:deleted|moved|saved|created|sent|updated|removed|in the trash)\b|,\s*(?:deleted|moved|saved|created|sent|updated|removed)\b/i;
/** "I can certainly build…", "I'm going to name it…" — an offer/announcement
 *  of work instead of the work: with no tool behind it, it is a claim. */
const ACTION_OFFER =
  /\bi can (?:certainly |definitely )?(?:build|create|write|make|delete|remove|open|save|send|schedule|move|rename|update)\b|\bi(?:'m| am) going to (?:build|create|write|make|put|place|name|delete|move|open|save)\b/i;
/** Roster claims only count as claims in a roster sentence — "I added him to
 *  the call", "he's on the roster" — so "I'll add that to my notes" or "let me
 *  put it another way" stays ordinary speech and never buys a second model
 *  call for a retry. */
const ROSTER_CONTEXT = /\b(?:call|roster|three-way|on the line|in the call)\b/i;
const NOT_A_NAME = /^(?:I|Ill|Im|Id|Ive|A|An|The|Well|So|Okay|And|But|Yes|No|Sure|Alright|Got|Done|Right|Now|Hey|Oh|Ah|Hmm|Let|That|This|It|He|She|They|We|You|If|When|Then|Also|Maybe|Sorry|Thanks|Thank)$/;
/** A roster sentence: about the call/roster, or naming someone (a capitalised
 *  name). "I added him to the call" yes; "I'll add that to my notes" no. */
const rosterScope = (s: string): boolean =>
  ROSTER_CONTEXT.test(s) || s.split(/\s+/).some((w) => /^[A-Z][a-z]{2,}/.test(w.replace(/^[^A-Za-z]+/, "")) && !NOT_A_NAME.test(w.replace(/[^A-Za-z]/g, "")));
const ROSTER_CLAIM =
  /\b(?:i(?:'m| am|'ll| will|'ve| have)?|let me|he's|she's|they're|already|officially|is|are|was|were|has been|have been)\b[^.!?]{0,40}\b(?:add(?:ed|ing)?|brought|bring(?:ing)?|put(?:ting)?|invit(?:e|ed|ing)|joined|on the (?:call|roster)|in the (?:call|roster))\b|\b(?:joined|is on|is in) the (?:call|roster)\b/i;
export const claimsUnbackedAction = (said: string): boolean =>
  ACTION_CLAIM.test(said) || DONE_SHAPE.test(said) || ACTION_OFFER.test(said) || (rosterScope(said) && ROSTER_CLAIM.test(said));

/** The user's turn reads as a request to do something (so a claim is expected to be backed). */
const REQUEST_INTENT =
  /\b(?:delete|remove|create|make|write|open|save|send|schedule|update|rename|move|run|build|fix|install|download)\b/i;
/** A roster request: "bring Carlton on", "add him to the call", "kick Carlton off". */
const ROSTER_REQUEST =
  /\b(?:bring|add|put|invite|kick|summon)\s+(?:[A-Z][a-z]+|him|her|them)\b|\b(?:bring|add|put|invite|kick|summon)\b[^.!?]{0,30}\b(?:on|off|to|in)\s+(?:the\s+)?(?:call|roster|line)\b/i;
export const looksLikeRequest = (userText: string): boolean => REQUEST_INTENT.test(userText) || ROSTER_REQUEST.test(userText);

/** A concrete file-producing request: the retry note can name the tool and its shape. */
const FILE_INTENT =
  /\b(?:html|file|game|script|code|page|document|markdown|json|css|js|ts|rust|python)\b/i;
export function retryNoteFor(userText: string): string {
  if (FILE_INTENT.test(userText) && /\b(?:create|build|write|make|generate|save|put)\b/i.test(userText)) {
    return "[You have NOT done that yet: no tool ran this turn. Call write_file NOW with the path (use Desktop/<name> when they said desktop) and the complete file content. If you cannot write files, say so plainly in one sentence.]";
  }
  return "[You have NOT done that yet: no tool ran this turn. Do it now by calling the tool, or say plainly that you can't do it.]";
}

const STAGE = /^\s*(?:\([^)]*\)[\s,]*)+/;
const CLOCK_PREFIX = [
  /^(?:the\s+)?time is\s+\d{1,2}:\d{2}[^.!?\n]*[.!?]\s*/i,
  /^\d{1,2}:\d{2}\s*(?:[ap]m)?[^.!?\n]*[.!?]\s*/i,
  /^(?:it'?s|it is)\s+(?:now\s+)?\d{1,2}:\d{2}\s*(?:[ap]m)?[^.!?\n]*[.!?]\s*/i,
];
const CLOCK_MAYBE = /^(?:\d{1,2}:?\d{0,2}|the time|time is|it'?s|it is)/i;
/** Instruction text that leaked into an answer, and timer meta-commentary. */
const CLOCK_META = /(?:[A-Z][a-z]+,\s*)?I remember that time is [^.]*\.\s*(?:I won'?t mention the time[^.]*\.\s*)?|I won'?t mention the time[^.]*\.\s*|Scheduling reference only[,:]?[^.]*\.\s*/g;
const DISCLAIMER = /^I'?m a language model,?\s*(?:so\s*)?I don'?t (?:experience|have) feelings[^.!?\n]*[.!?]\s*/i;
const DISCLAIMER_MAYBE = /^I'?m a(?: language model)?$/i;
const AI_MAYBE = /^As an A(?:I)?$/i;

export interface GuardOpts {
  /** Past turn openers, newest last. The guard reads it and the caller keeps it. */
  openers: string[];
  userText: string;
  /** A mood tag the brain opened with: shown by the orb, stripped from speech. */
  onMood?: (mood: Mood) => void;
  /** Sentences already said in recent turns: a near-repeat is dropped, not re-said. */
  recentSentences?: readonly string[];
  /** Recent turn texts (user and assistant): a quote attributed to the
   *  conversation must actually appear in one of them. */
  recentTexts?: readonly string[];
  /** The owner is correcting the brain: descriptions stay dropped. */
  repair?: boolean;
  /** Sentence budget override (a short emotional bid gets one sentence). */
  maxSentences?: number;
  /** Live visual sources this turn ("camera"/"screen"); undefined = unknown. */
  liveSources?: readonly string[];
  /** A scene/bid turn (speechAct): filler-only replies are held for one retry. */
  scene?: boolean;
  /** The owner's first name, for the name-frequency cap. */
  ownerName?: string;
  /** The previous reply already used the owner's name. */
  ownerNameRecently?: boolean;
  /** Who is speaking this turn (the host's display name, or a guest's card
   *  name). A first-person sentence that names them in the third person —
   *  "glad you want to speak with Maria", said by Maria — is persona
   *  read-back, not address; the scrub says "me" instead. */
  speakerName?: string;
}

/** A present-tense seeing claim about a source that is not live this turn:
 *  the phantom-vision tell ("I'm seeing the Instagram page…" with share off). */
export const unseenClaim = (sentence: string, liveSources: readonly string[]): boolean => {
  if (!liveSources.includes("screen") && /\b(i can see|i'm seeing|i see|looking at)\b[^.]{0,60}\b(screen|instagram|post|page|browser|safari)\b/i.test(sentence)) return true;
  if (!liveSources.includes("camera") && /\b(i can see|i'm seeing|i see) you\b/i.test(sentence)) return true;
  return false;
};

/** The camera looks at the man who is talking to us. A masculine/neutral third
 *  person in a sentence that is not about the shared screen is therefore him —
 *  and has to be said as "you". "She/her" is left alone: a woman in the room or
 *  in the "be that person on screen" bit is not the owner. */
const OWNER_THIRD_PERSON = /\b(?:he|him|his|the (?:person|man|guy)|this guy|that guy)\b/i;
const SCREEN_MENTION = /\b(?:on (?:the|your) (?:screen|picture|photo|image)|in (?:the|that) (?:picture|photo|image|screen)|shared screen|instagram|safari|browser|photo|picture|screenshot|post|page|profile|caption|likes)\b/i;

export const ownerInThirdPerson = (sentence: string): boolean =>
  OWNER_THIRD_PERSON.test(sentence) && !SCREEN_MENTION.test(sentence);

/** Closed rewrite table for a sentence about the man on camera. Verb agreement
 *  has to be listed: "he looks" -> "you look", not "you looks". The bare "he"
 *  rule is last so the conjugated forms win. Noun phrases only lead a sentence
 *  ("The man looks tired" -> "You look tired"); mid-sentence "the person I was
 *  referring to" is a sentence *about the word*, not about him, and stays. */
const THIRD_TO_SECOND: readonly (readonly [RegExp, string])[] = [
  [/\bhe's got\b/gi, "you've got"],
  [/\bhe's\b/gi, "you're"],
  [/\bhe is\b/gi, "you are"],
  [/\bhe was\b/gi, "you were"],
  [/\bhe has\b/gi, "you have"],
  [/\bhe looks\b/gi, "you look"],
  [/\bhe seems\b/gi, "you seem"],
  [/\bhe appears\b/gi, "you appear"],
  [/\bhe wears\b/gi, "you wear"],
  [/\bhe sounds\b/gi, "you sound"],
  [/\bhe likes\b/gi, "you like"],
  [/\bhe loves\b/gi, "you love"],
  [/\bhe wants\b/gi, "you want"],
  [/\bhe knows\b/gi, "you know"],
  [/\bhe smiles\b/gi, "you smile"],
  [/\bhe sits\b/gi, "you sit"],
  [/\bhe stands\b/gi, "you stand"],
  [/\bhis\b/gi, "your"],
  [/\bhim\b/gi, "you"],
  [/\bhe\b/gi, "you"],
];

/** The verb right after the owner's name needs its second-person form:
 *  "George is showing me" → "you are showing me". */
const SECOND_PERSON_VERB: Record<string, string> = {
  is: "are", was: "were", has: "have", does: "do",
  "isn't": "aren't", "wasn't": "weren't", "hasn't": "haven't", "doesn't": "don't",
  looks: "look", seems: "seem", sounds: "sound", wears: "wear", likes: "like", loves: "love",
  wants: "want", knows: "know", shows: "show", shares: "share", says: "say", tells: "tell",
  sees: "see", goes: "go", comes: "come", makes: "make", takes: "take", gives: "give",
  gets: "get", keeps: "keep", sits: "sit", stands: "stand", smiles: "smile", feels: "feel",
  thinks: "think", remembers: "remember", saved: "saved", can: "can", will: "will",
  would: "would", should: "should", could: "could",
};

export const toSecondPerson = (sentence: string, ownerName?: string): string => {
  let out = sentence;
  // The owner's own name said back in the third person ("George is showing
  // me…") is still him, the same law as he/him when a camera or the screen is
  // live. Possessives become "your"; the verb after the name agrees with "you".
  const name = ownerName?.trim();
  if (name) {
    const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const named = out.replace(new RegExp(`\\b${esc}(?:['’]s)?\\b`, "gi"), (m) => (/['’]s$/i.test(m) ? "your" : "you"));
    if (named !== out) {
      out = named.replace(/\byou\s+([A-Za-z]+(?:['’][a-z]+)?)/gi, (m, w: string) => {
        const to = SECOND_PERSON_VERB[w.toLowerCase().replace("’", "'")];
        return to === undefined ? m : `you ${to}`;
      });
    }
  }
  if (!ownerInThirdPerson(out)) return out === sentence ? sentence : capitalizeSecondPerson(out);
  // A noun phrase is the subject only when a describing verb follows it right
  // away: "The man looks tired" -> "He looks tired" -> "You look tired".
  // "The person I was referring to is you" is a sentence about the word, so it
  // never reaches this rule.
  const lead = /^(\s*["“]?)(?:the person|the man|this guy|that guy)\b(?:'s)?(?=\s+(?:is|was|has|had|looks?|seems?|appears?|wears?|sounds?|smiles?|sits?|stands?)\b)/i;
  out = out.replace(lead, (_m, s: string) => s + "He");
  out = THIRD_TO_SECOND.reduce((s, [re, to]) => s.replace(re, to), out);
  return capitalizeSecondPerson(out);
};

const capitalizeSecondPerson = (s: string): string =>
  s.replace(/^(\s*["“]?)(\p{L})/u, (_m, lead: string, c: string) => lead + c.toUpperCase());

/** Two sentences saying the same thing (word-set overlap), scene descriptions
 *  included. Short fragments never count: they are cheap to say again. */
export const sameSentence = (a: string, b: string): boolean => {
  const words = (s: string) => new Set(normalize(s).split(" ").filter(Boolean));
  const wa = words(a), wb = words(b);
  if (wa.size < 4 || wb.size < 4) return false;
  let inter = 0;
  for (const w of wa) if (wb.has(w)) inter++;
  const union = wa.size + wb.size - inter;
  return union > 0 && inter / union >= 0.7;
};

/** A sentence that puts quoted words in the conversation's mouth ("The words
 *  are: \"…\"", "you said \"…\"") when those words appear in no recent turn:
 *  the brain inventing what it supposedly just said, instead of remembering.
 *  Quotes with no attribution (describing text on screen) are not checked. */
const QUOTE_ATTRIBUTION = /\b(?:the words are|the phrase is|you said|you told me|i said|you called|words were)\b/i;
export const isFabricatedQuote = (sentence: string, recentTexts: readonly string[], userText = ""): boolean => {
  if (!QUOTE_ATTRIBUTION.test(sentence)) return false;
  const quotes = [...sentence.matchAll(/["“]([^"”]{4,})["”]/g)].map((m) => normalize(m[1]!)).filter(Boolean);
  if (!quotes.length) return false;
  const hay = normalize([...recentTexts, userText].join("\n"));
  return quotes.some((q) => !hay.includes(q));
};

/** The owner reacted, asked, or declared: the reply must answer that first,
 *  not re-describe the screen. */
const REACTIVE_USER = /\b(i am|i'm|i was|i would|i want|i like|i love|i feel|i think|my|me|do you|did you|are you|can you|what|why|how|really)\b/i;
/** The owner reacted or corrected: they come first, the view in one clause. */
export const reactsTo = (text: string, repair = false): boolean => repair || REACTIVE_USER.test(text);
/** A sentence that only narrates the view, opening a reply. */
const DESCRIPTION_OPENER = /^(i can see|i see|she'?s|he'?s|she is|he is|the (picture|post|screen|image|photo) (?:is )?(?:shows|showing)|lying|wearing)\b/i;
/** Sentence-initial sight announcements. Not banned — "I can see you" is
 *  natural once — but a repeated one is a tic: see `openerKey`. */
const SEEING_LEAD = /^(?:i can see|i see|i'?m seeing|i can make out|i'?m looking at)\b\s*/i;
/** Screen-content nouns: the details a fabricated sighting is built from. A
 *  sentence carrying these right after a dropped sight-claim rides the same
 *  fate — "The post has 2,415 likes…" is the claim's tail, not a memory. */
const SCREEN_CONTENT = /\b(?:post|page|likes?|comments?|caption|feed|profile|photo|picture|instagram|safari|browser|@\w+)\b/i;
/** A sentence that narrates the owner from outside ("You sound like…",
 *  "Based on the sound of that…") instead of answering him. Dropped as a
 *  lead; when it is the whole reply the runner re-asks once, plainly. */
const NARRATOR = /^(?:well,?\s*)?(?:you sound like|it sounds like|that sounds like|based on (?:the sound|what you (?:said|say|just said))|from (?:the sound|what you said))\b/i;
export const isNarratorSentence = (sentence: string): boolean => NARRATOR.test(sentence.trim());
/** Grandiose generated-for-effect phrases ("you glorious thing", "baptize my
 *  audio", a feelings rollercoaster): the purple tell. Small list on purpose —
 *  these exact constructions, not a general metaphor ban. */
const PURPLE = /\b(?:glorious thing|you glorious|baptize my (?:audio|ears)|definitely going places|(?:fantastic|emotional|feeling) roller ?coaster)\b/i;
export const isPurpleSentence = (sentence: string): boolean => PURPLE.test(sentence);
/** A whole sentence that is praise, a generic question-back, or "go on" with
 *  no substance in it. In a scene/bid turn it is held (then dropped) instead
 *  of spoken: the runner's one retry answers what he actually said. */
const FILLER_SENTENCE = /^(?:i'?m so (?:glad|happy|pleased)|that'?s (?:great|wonderful|amazing|lovely|nice)|how (?:wonderful|lovely|nice)|what'?s on your mind|what are you thinking|tell me more(?: about (?:that|it))?|go on(?: then)?)[.!?]?$/i;
export const isFillerSentence = (sentence: string): boolean => FILLER_SENTENCE.test(sentence.trim());
/** Every sentence in the reply is filler: nothing was actually said. */
export const isFillerOnly = (text: string): boolean => {
  const spans = text.split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
  return spans.length > 0 && spans.every((s) => isFillerSentence(s) || BARE_ACK.test(s));
};
/** The guard saw the reply's words and rejected every one of them (narrator,
 *  purple, or scene filler): the runner may re-ask once, plainly. A provider
 *  that sent nothing at all (`guardSaw` false) and a reasoning leak are not
 *  retried — those keep their existing paths. */
export const needsFillerRetry = (
  said: string,
  o: { guardSaw: boolean; stepLeak: boolean; proactive: boolean; hasToolCalls: boolean; alreadyRetried: boolean },
): boolean => !said.trim() && o.guardSaw && !o.stepLeak && !o.proactive && !o.hasToolCalls && !o.alreadyRetried;

/** Speaker echo gate: should this transcript be dropped as the agent's own
 *  voice leaking back through the mic? The client reports when its playback
 *  last ended (`ownAudioEndedAt`, epoch ms); a short utterance landing right
 *  after, that is a bare interjection or a fragment of what she just said,
 *  is her echo ("yeah" heard as "bye"). Control words and anything with
 *  real content always pass — barge-in must keep working. Mirrors the Rust
 *  `echo_gate` in native/alice-say. */
export function echoGate(utterance: string, recentSpoken: string, nowMs: number, ownAudioEndedAt: number): boolean {
  if (!ownAudioEndedAt || nowMs < ownAudioEndedAt) return false;
  if (nowMs - ownAudioEndedAt > 1200) return false;
  const norm = normalize(utterance);
  if (!norm) return false;
  const words = norm.split(" ").filter(Boolean);
  const first = words[0] ?? "";
  if (first === "stop" || first === "wait" || first === "no" || first === "cancel" || first === "never" || norm.startsWith("hold on")) return false;
  if (words.length >= 4) return false;
  const BARE = ["yeah", "yes", "bye", "goodbye", "hi", "hello", "hey", "ok", "okay", "mm", "mhm", "hmm", "uh", "uh huh", "thanks", "thank you"];
  if (BARE.includes(norm)) return true;
  const recent = normalize(recentSpoken);
  if (!recent) return false;
  if (recent.includes(norm)) return true;
  const recentSet = new Set(recent.split(" ").filter(Boolean));
  return words.every((w) => recentSet.has(w));
}

/** Openers that wear out by repetition alone — "Well, …" three turns running
 *  with different words after it still sounds like the same answer. */
const FILLER_STARTER = new Set(["well", "so", "right", "yeah", "yes", "oh", "and", "honestly"]);
/** A turn actually about the owner's name or his own image, where naming him
 *  is the answer rather than a tic. */
const NAME_OK_TURN = /\b(?:what(?:'s| is) my name|who am i|my name|do you know my name|how do i look|am i on camera|look at me|watch me)\b/i;

/**
 * One turn's guard. `push` takes streamed text and returns the part to speak
 * now; `endStep` flushes a step and resets the sentence budget (a tool bridge
 * must not spend the final answer's budget); `endTurn` records the opener.
 */
/** Phrases rewritten to their simpler forms before speech, longest first.
 *  Deterministic style corrections; matching is case-insensitive. */
const PHRASE_REWRITES: readonly [string, string][] = [
  ["Got it, I'll keep that time in mind for any scheduling questions.", "Got it, I'll keep that time in mind."],
].sort((a, b) => (b[0] ?? "").length - (a[0] ?? "").length) as [string, string][];

function replaceCi(haystack: string, needle: string, replacement: string): string {
  if (!needle) return haystack;
  const re = new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
  return haystack.replace(re, replacement);
}

export const applyPhraseRewrites = (s: string): string =>
  PHRASE_REWRITES.reduce((acc, [from, to]) => replaceCi(acc, from, to), s);

/** Streaming rewriter: holds back only a trailing fragment that could still
 *  grow into one of the source phrases; everything safe passes through. */
export class PhraseRewriteFilter {
  private carry = "";
  push(chunk: string): string {
    let data = this.carry + chunk;
    this.carry = "";
    data = applyPhraseRewrites(data);
    let holdLen = 0;
    const sourceLen = PHRASE_REWRITES[0]?.[0].length ?? 0;
    const maxCheck = Math.min(data.length, Math.max(0, sourceLen - 1));
    for (let k = maxCheck; k > 0; k--) {
      const tail = data.slice(data.length - k).toLowerCase();
      const fits = PHRASE_REWRITES.some(([from]) => from.slice(0, k).toLowerCase() === tail);
      if (fits) { holdLen = k; break; }
    }
    if (holdLen > 0) {
      this.carry = data.slice(data.length - holdLen);
      data = data.slice(0, data.length - holdLen);
    }
    return data;
  }
  flush(): string {
    const tail = this.carry;
    this.carry = "";
    return tail;
  }
}

/** Chat-template tokens a model must never be heard saying. The first one
 *  ends the turn's real speech: everything after it is the model inventing
 *  the next turn (`<|im_end|>` then a fake `<|im_start|>user …`). */
const TEMPLATE_TOKENS = ["<|im_start|>", "<|im_end|>", "<|endoftext|>", "<|eot_id|>", "</s>", "<|user|>", "<|assistant|>", "{{user}}", "{{char}}", "[INST]", "[/INST]"] as const;

/** Stateless form: truncate at the first leaked template token. */
export const stripTemplateTokens = (s: string): string => {
  let cut = -1;
  for (const tok of TEMPLATE_TOKENS) {
    const i = s.indexOf(tok);
    if (i >= 0 && (cut < 0 || i < cut)) cut = i;
  }
  return cut >= 0 ? s.slice(0, cut) : s;
};

/** Streaming form: a token can split across chunks (`<|im_` then `end|>`),
 *  so a trailing partial token is held back instead of spoken, and once a
 *  complete token lands the rest of the step is dropped until reset. */
class TemplateTokenFilter {
  private carry = "";
  private cutNow = false;

  push(chunk: string): string {
    if (this.cutNow) return "";
    let data = this.carry + chunk;
    this.carry = "";
    let idx = -1;
    for (const tok of TEMPLATE_TOKENS) {
      const i = data.indexOf(tok);
      if (i >= 0 && (idx < 0 || i < idx)) idx = i;
    }
    if (idx >= 0) {
      this.cutNow = true;
      return data.slice(0, idx);
    }
    let hold = 0;
    for (const tok of TEMPLATE_TOKENS) {
      for (let k = Math.min(tok.length - 1, data.length); k >= 1; k--) {
        if (tok.startsWith(data.slice(data.length - k)) && k > hold) hold = k;
      }
    }
    if (hold > 0) {
      this.carry = data.slice(data.length - hold);
      data = data.slice(0, data.length - hold);
    }
    return data;
  }

  /** End of step: a held fragment is an incomplete token — debris, dropped. */
  flush(): string {
    this.carry = "";
    return "";
  }

  reset(): void {
    this.carry = "";
    this.cutNow = false;
  }

  get cut(): boolean {
    return this.cutNow;
  }
}

/** Strong plan markers for the mid-stream cut (mirrors the Rust
 *  `reasoning_cut_re`): a sentence starting with one, after real speech has
 *  begun, is the model switching into its scaffold. Markdown dressing
 *  ("**Thinking Process:**", "## Thinking") counts, and a bare "Thinking:"
 *  only when it is a label — never the plain verb ("Thinking about it, I'd…"). */
const REASONING_CUT = /(?:^|[.!?\n]\s+)[*_#>\s]{0,6}(here'?s a thinking|here is my thinking|thinking(?:\s+process\b|\s*[:：](?:\s|$|\*)|(?=\s*(?:\n|$)))|thought process|analyze the request|determine (?:context|the (?:output|response|action)|the information)|formulate|execute step|execution plan|step\s+\d+\s*\(|initial draft|self[-\s]correction|final check|final (?:output|response)(?:\s+generation)?\b|final polish|construct the output|identify the\b|recall constraints|refining\b|the user (?:wants|asks|said|says|is asking))/i;

function reasoningCutAt(text: string): number {
  const m = REASONING_CUT.exec(text);
  if (!m) return -1;
  // Keep nothing of the marker's dressing ("## Thinking", "**Thinking
  // Process:**"): walk back over markdown and spaces so the cut lands before
  // them, never mid-decoration.
  let idx = m.index + (m[0].length - m[1]!.length);
  while (idx > 0 && /[*_#>\s]/.test(text[idx - 1]!)) idx--;
  return idx;
}

export class ReplyGuard {
  private prefixDone = false;
  private prefixBuf = "";
  private spoken = "";
  private sentences = 0;
  private cut = false;
  /** The last allowed sentence, held until it ends. */
  private pending = "";
  /** This step's mood already announced (decidePrefix may re-run while held). */
  private moodSent = false;
  /** Rewrites phrases across chunk boundaries before speech. */
  private phraseFilter = new PhraseRewriteFilter();
  /** Truncates at the first leaked chat-template token. */
  private templateFilter = new TemplateTokenFilter();
  /** Repetition runaway state: last word (lowercased) and its run length. */
  private runWord = "";
  private runLen = 0;
  /** A reasoning scaffold started mid-reply: rest of this step is dropped. */
  private reasoningCut = false;

  constructor(private readonly opts: GuardOpts) {}

  push(chunk: string): string {
    if (this.cut) return "";
    let text = this.phraseFilter.push(chunk);
    text = this.templateFilter.push(text);
    if (this.templateFilter.cut && !text) return "";
    if (this.reasoningCut) return "";
    const cutAt = reasoningCutAt(text);
    if (cutAt >= 0) {
      this.reasoningCut = true;
      text = text.slice(0, cutAt);
      if (!text) return "";
    }
    if (!this.prefixDone) {
      this.prefixBuf += text;
      const decided = this.decidePrefix(this.prefixBuf);
      if (decided === null) return "";
      this.prefixDone = true;
      this.prefixBuf = "";
      text = decided;
    }
    return this.budget(collapseRepeat(text));
  }

  /** End of a model step: flush what was held, then give the next step a full budget. */
  endStep(): string {
    let out = "";
    // Release anything the phrase rewriter was holding back.
    const heldPhrase = this.phraseFilter.flush();
    if (heldPhrase) {
      let cleaned = this.templateFilter.push(heldPhrase);
      const cutAt = reasoningCutAt(cleaned);
      if (cutAt >= 0) { this.reasoningCut = true; cleaned = cleaned.slice(0, cutAt); }
      if (cleaned) out += this.budget(collapseRepeat(cleaned));
    }
    this.templateFilter.flush();
    if (!this.prefixDone && this.prefixBuf) {
      const decided = this.decidePrefix(this.prefixBuf, true);
      this.prefixDone = true;
      this.prefixBuf = "";
      if (decided) out += this.budget(collapseRepeat(decided));
    }
    // The turn ended mid-sentence: speak what is there, it is the natural end.
    // A trailing separator after the last full sentence is not a sentence.
    if (this.pending.trim()) out += this.flushSentence();
    this.pending = "";
    this.sentences = 0;
    this.cut = false;
    this.moodSent = false;
    this.prefixDone = false;
    this.templateFilter.reset();
    this.runWord = "";
    this.runLen = 0;
    this.reasoningCut = false;
    return out;
  }

  /** End of the turn: remember how it opened so the next turn can differ. */
  endTurn(): void {
    const key = openerKey(this.spoken);
    if (key) {
      this.opts.openers.push(key);
      if (this.opts.openers.length > OPENERS_KEPT) this.opts.openers.splice(0, this.opts.openers.length - OPENERS_KEPT);
    }
    this.recentSpoken.length = 0;
  }

  /** Everything actually emitted this turn. */
  get said(): string { return this.spoken; }

  // Decide the leading noise as early as it can be decided, holding only while
  // the buffer could still turn into one of the patterns.
  private decidePrefix(buf: string, force = false): string | null {
    let t = buf;
    const mood = t.match(MOOD_TAG);
    if (mood) {
      if (!this.moodSent) { this.moodSent = true; this.opts.onMood?.(mood[1]!.toLowerCase() as Mood); }
      t = t.slice(mood[0].length);
    } else if (!force && MOOD_MAYBE.test(t) && t.length < 16) return null;
    const stage = t.match(STAGE);
    if (stage) t = t.slice(stage[0].length);
    else if (!force && /^\s*\(/.test(t) && t.length < 200) return null;

    const askedTime = asksForTime(this.opts.userText);
    if (!askedTime) {
      let stripped = false;
      for (const re of CLOCK_PREFIX) {
        const m = t.match(re);
        if (m) { t = t.slice(m[0].length); stripped = true; break; }
      }
      if (!stripped && !force && !/[.!?\n]/.test(t) && CLOCK_MAYBE.test(t.trim()) && t.length < 90) return null;
    }
    // Meta first: stripping the clock patterns first would orphan the bare
    // acknowledgment in front of them ("Got it. " with nothing after it).
    const meta = this.stripMetaLead(t, force);
    if (meta === null) return null;
    t = meta.replace(CLOCK_META, "");
    const repeated = this.dropRepeatedLead(t, force);
    if (repeated === null) return null;
    t = repeated;

    if (DISCLAIMER.test(t)) {
      t = "I don't have feelings like you do. " + t.replace(DISCLAIMER, "");
    } else if (!force && !/[.!?\n]/.test(t) && (DISCLAIMER_MAYBE.test(t.trim()) || AI_MAYBE.test(t.trim()))) {
      return null;
    }

    // The opener: compare once there are enough words to compare.
    const words = t.trimStart().split(/\s+/).filter(Boolean);
    if (words.length < 4 && !force && !/[.!?]/.test(t)) return null;
    const key = openerKey(t);
    if (key && key !== "i see" && this.opts.openers.includes(key)) {
      // Only the matched opener goes; the words after it are the content.
      const rest = words.slice(3).join(" ").replace(/^[-–—,:;.!?]+\s*/, "");
      // The stand-in keeps a trailing space: the next streamed chunk starts a
      // new sentence, and buffering must not weld "Right." to "Two. ".
      t = rest.length >= 3 ? rest.charAt(0).toUpperCase() + rest.slice(1) : "Right. ";
    } else {
      // No exact opener repeat, but a filler starter ("Well,") opening the
      // last replies wears the same way: strip it when it already opened one
      // of the last three turns. The stripped turn records no opener, so the
      // streak breaks instead of rolling on.
      const first = words[0] ?? "";
      const firstNorm = normalize(first);
      const recentFirsts = this.opts.openers.slice(-3).map((k) => k.split(" ")[0]);
      if (FILLER_STARTER.has(firstNorm) && recentFirsts.includes(firstNorm)) {
        const rest = words.slice(1).join(" ").replace(/^[-–—,:;.!?]+\s*/, "");
        if (rest.length >= 3) t = rest.charAt(0).toUpperCase() + rest.slice(1);
      }
    }
    t = this.capOwnerName(t);
    return t;
  }

  // The owner's name at most once per reply, and not in back-to-back replies
  // (unless the turn is about his name or his own image). A name every
  // sentence is a tic, not address. With the camera or screen live every
  // name is rewritten to "you" per sentence, so leave the names for that.
  private capOwnerName(t: string): string {
    const name = this.opts.ownerName?.trim();
    if (!name) return t;
    if (this.seesOwner() && !NAME_OK_TURN.test(this.opts.userText)) return t;
    const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const dropAll = !!this.opts.ownerNameRecently && !NAME_OK_TURN.test(this.opts.userText);
    const re = new RegExp(`(?:,\\s*)?\\b${esc}\\b(?:\\s*,)?\\s*`, "gi");
    let seen = 0;
    let removedAtStart = false;
    const out = t.replace(re, (m, offset: number) => {
      seen++;
      if (dropAll || seen > 1) {
        if (!t.slice(0, offset).trim()) removedAtStart = true;
        const before = t[offset - 1] ?? "";
        const after = t[offset + m.length] ?? "";
        return /\w/.test(before) && /\w/.test(after) ? " " : "";
      }
      return m;
    });
    let cleaned = out.replace(/\s{2,}/g, " ").replace(/^\s*,\s*/, "");
    if (removedAtStart) cleaned = cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
    return cleaned;
  }

  // Drop leading instruction-echo sentences ("Understood. I won't mention the
  // time…"): bare acknowledgments count only when a meta sentence follows.
  // Holds (null) while an unfinished sentence could still turn meta, or while
  // everything seen so far is meta and content may yet arrive.
  private stripMetaLead(t: string, force: boolean): string | null {
    const spans = [...t.matchAll(/[^.!?\n]+(?:[.!?]+)?/g)].map((m) => ({ text: m[0]!, start: m.index }));
    if (!spans.length) return t;
    if (!force) {
      const last = spans.at(-1)!;
      if (!/[.!?]/.test(last.text) && (META_MAYBE.test(last.text) || BARE_ACK.test(last.text.trim()))) return null;
    }
    let drop = 0;
    while (drop < spans.length) {
      const s = spans[drop]!.text.trim();
      if (isMetaSentence(s)) { drop++; continue; }
      if (BARE_ACK.test(s) && spans[drop + 1] && isMetaSentence(spans[drop + 1]!.text)) { drop++; continue; }
      break;
    }
    if (!drop) return t;
    if (drop >= spans.length) return force ? "" : null;
    const rest = t.slice(spans[drop]!.start).replace(/^\s+/, "");
    if (!rest.trim() && !force) return null;
    return rest;
  }

  // Drop leading sentences already said (scene descriptions re-read verbatim),
  // a bare acknowledgment the next sentence repeats the word of, a stuttered
  // short sentence ("Right. Right."), and a pure view-description opening when
  // the owner just reacted or asked and real content follows it. A lone
  // description is kept: something beats silence. Holds while the opening
  // sentence is still arriving.
  private dropRepeatedLead(t: string, force: boolean): string | null {
    const recent = this.opts.recentSentences ?? [];
    const reactive = !!this.opts.repair || REACTIVE_USER.test(this.opts.userText);
    // A closing quote after the full stop stays with its sentence, or a
    // quoted span would be split across two of these.
    const spans = [...t.matchAll(/[^.!?\n]+(?:[.!?]+["”']?)?/g)].map((m) => ({ text: m[0]!, start: m.index }));
    if (!spans.length) return t;
    let drop = 0;
    let cascade = 0; // sentences riding on a phantom claim share its fate
    while (drop < spans.length) {
      const s = spans[drop]!.text.trim();
      if (this.opts.liveSources && unseenClaim(s, this.opts.liveSources)) { drop++; cascade = 2; continue; }
      if (cascade > 0 && SCREEN_CONTENT.test(s)) { drop++; cascade--; continue; }
      cascade = 0;
      // Narrating him ("You sound like…") or purple ("you glorious thing") as
      // the lead: dropped, the content after it stands. Alone, it is dropped
      // whole (force) or held for what may follow (streaming).
      if (isNarratorSentence(s) || isPurpleSentence(s)) { drop++; continue; }
      // A fabricated self-quote as the lead ("The words are: \"…\"") when no
      // recent turn contains those words: dropped, what follows stands.
      if (this.opts.recentTexts && isFabricatedQuote(s, this.opts.recentTexts, this.opts.userText)) { drop++; continue; }
      // A filler-only sentence in a scene/bid turn ("I'm so glad!", a generic
      // question-back): dropped when content follows; held when it stands
      // alone, so nothing empty is spoken before the runner's one retry.
      if (this.opts.scene && isFillerSentence(s)) {
        if (drop < spans.length - 1) { drop++; continue; }
        return force ? "" : null;
      }
      const dup = recent.some((r) => sameSentence(s, r));
      // A sight announcement opening again after it opened a recent turn is
      // the tic to cut — when real content follows it. Alone it stands, and
      // the exact-opener strip above deliberately skips "i see" so no reply
      // is ever reduced to a headless fragment ("Smile is great").
      const seeingRepeat = SEEING_LEAD.test(s) && this.opts.openers.slice(-3).includes("i see");
      const narrateFirst = (reactive || seeingRepeat) && DESCRIPTION_OPENER.test(s) && drop < spans.length - 1;
      const next = spans[drop + 1]?.text.trim() ?? "";
      // "Yeah. Yeah, that's very instagram." — the bare ack the next sentence
      // opens the same way as adds nothing. "Right. Right." never needed saying twice.
      const ackDup = !!next && BARE_ACK.test(s) && firstWord(next) === firstWord(s);
      const stutter = !!next && sameShortSentence(s, next);
      if (dup || narrateFirst || ackDup || stutter) { drop++; continue; }
      break;
    }
    if (!drop) return t;
    if (drop >= spans.length) return force ? "" : null;
    return t.slice(spans[drop]!.start).replace(/^\s+/, "");
  }

  // Hold one whole sentence at a time: that is where the second-person fix
  // applies ("he looks" -> "you look"), and it keeps every cut at a boundary.
  // A full stop only ends a sentence once a space follows it, so "1.5" and
  // "Mr. Smith" do not split one.
  /** Repetition runaway: the same word over and over ("yeah, yeah, yeah…"
   *  ×70) is a loop, not speech. Keep the first three, drop the rest, and
   *  at eight in a row cut the step. State spans chunks within a step;
   *  sentence terminators reset the run. Returns [cleaned, hitLimit]. */
  private applyRunaway(s: string): [string, boolean] {
    let out = "";
    let sep = "";
    const chars = [...s];
    const isWord = (ch: string): boolean => /[\p{L}\p{N}']/u.test(ch);
    for (let idx = 0; idx < chars.length;) {
      const ch = chars[idx]!;
      if (isWord(ch)) {
        let word = ch;
        idx++;
        while (idx < chars.length && isWord(chars[idx]!)) { word += chars[idx]; idx++; }
        const lw = word.toLowerCase();
        if (this.runWord && lw === this.runWord) this.runLen++;
        else { this.runWord = lw; this.runLen = 1; }
        if (this.runLen <= 3) out += sep + word;
        else if (this.runLen >= 8) return [out, true];
        sep = "";
      } else {
        sep += ch;
        idx++;
        if (ch === "." || ch === "!" || ch === "?" || ch === "\n") { this.runWord = ""; this.runLen = 0; }
      }
    }
    if (this.runLen <= 3) out += sep;
    return [out, false];
  }

  private budget(s: string): string {
    if (!s || this.cut) return "";
    const [cleaned, hitLimit] = this.applyRunaway(s);
    const max = this.opts.maxSentences ?? (asksForDetail(this.opts.userText) ? LONG : SHORT);
    let out = "";
    for (const ch of cleaned) {
      if (this.cut) break;
      if (this.sentences >= max) { this.cut = true; break; }
      this.pending += ch;
      if (/[.!?]["”']?\s$/.test(this.pending) && !/\b(?:mr|mrs|ms|dr|st|vs|etc)\.\s$/i.test(this.pending)) {
        out += this.flushSentence();
        if (this.sentences >= max) this.cut = true;
      }
    }
    if (hitLimit) this.cut = true;
    return out;
  }

  private flushSentence(): string {
    const full = this.pending;
    const trail = full.match(/\s+$/)?.[0] ?? "";
    const sentence = this.scrubSelfStage(this.secondPerson(full.slice(0, full.length - trail.length)));
    // Carry the space to the next sentence so no reply ends with one.
    this.pending = trail;
    // A model that prints its draft and then its answer says the same
    // sentence twice, word for word. Real speech never repeats a whole
    // sentence exactly, so a copy of one spoken moments ago is dropped.
    const trimmed = sentence.trim();
    if (isIdentityDisclaimer(trimmed)) return "";
    if (trimmed.length > 12 && this.recentSpoken.some((s) => sameSentence(s, sentence))) {
      return "";
    }
    this.recentSpoken.push(sentence);
    if (this.recentSpoken.length > 6) this.recentSpoken.shift();
    this.sentences++;
    this.spoken += sentence;
    return sentence;
  }

  /** The last few sentences spoken this turn, to drop an exact repeated copy. */
  private recentSpoken: string[] = [];

  /** The camera is his eye on the person talking to us, and the shared screen
   *  may be this very app and its transcript: with either live, the owner
   *  written as "he" or by his name is still "you". A turn asking who he is or
   *  how he looks is about him rather than a description of a stranger, so it
   *  stays as said. */
  // Persona read-back mid-sentence, which the lead-only strips in
  // decidePrefix cannot reach: a parenthetical describing the speaker's own
  // voice ("(Maria's voice is warm and quick)") is a stage direction, never
  // speech — dropped anywhere in the sentence. And a first-person sentence
  // naming the speaker in the third person ("glad you want to speak with
  // Maria", said by Maria) says "me" instead. The host naming a guest is
  // untouched: the pattern needs the SPEAKER's own name.
  private scrubSelfStage(sentence: string): string {
    let s = sentence.replace(/\s*\([^)]*\b(?:voice|tone|accent|delivery)\b[^)]*\)/gi, "");
    const name = this.opts.speakerName?.trim();
    if (name) {
      const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      // "ask Carlton" in Carlton's own mouth is still third person: the
      // speaker asking to be asked says "ask me", first person or not.
      s = s.replace(new RegExp(`\\b(ask|tell) ${esc}\\b`, "gi"), "$1 me");
      if (/\b(i|i'?m|i'?ve|my|me)\b/i.test(s)) {
        s = s.replace(new RegExp(`\\b(speak|talk|chat) with ${esc}\\b`, "gi"), "$1 with me");
      }
    }
    // Keep the stream's separator space: flushSentence splits it off as the
    // trail, so a sentence scrubbed at its head must not eat the join.
    const lead = /^\s/.test(sentence) ? " " : "";
    return lead + s.replace(/\s{2,}/g, " ").replace(/^\s+/, "").replace(/\s+([.!?,])/g, "$1");
  }

  private seesOwner(): boolean {
    const live = this.opts.liveSources;
    return !!live?.includes("camera") || !!live?.includes("screen");
  }

  private secondPerson(sentence: string): string {
    if (!this.seesOwner() || NAME_OK_TURN.test(this.opts.userText)) return sentence;
    return toSecondPerson(sentence, this.opts.ownerName);
  }
}
