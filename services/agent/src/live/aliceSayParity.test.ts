// Parity between the Rust alice-say addon and the TypeScript guards it
// replaces. The corpus is the same shape as the /tmp corpus that gated the
// port: stateless helpers over tricky strings, then the streaming guard
// fed identical chunks. Skipped when the addon is not built (CI without
// `pnpm native:build` runs the TypeScript suite only).
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  ReplyGuard, openerKey, asksForDetail, asksForTime, collapseRepeat, isMetaSentence, isIdentityDisclaimer,
  claimsUnbackedAction, looksLikeRequest, retryNoteFor, unseenClaim, ownerInThirdPerson,
  toSecondPerson, sameSentence, isFabricatedQuote, reactsTo, isNarratorSentence,
  isPurpleSentence, isFillerSentence, isFillerOnly, needsFillerRetry, applyPhraseRewrites, stripTemplateTokens, echoGate,
} from "./replyGuards.ts";
import { stripReasoning as tsStripReasoning, REASONING_OPEN } from "../memory/recall.ts";
import { classifySpeechAct, isViewCorrection, rhythmCue } from "./speechAct.ts";
import { reactionKey, isReaction, isNearReaction } from "./reaction.ts";
import { createReplyGuard } from "./nativeSay.ts";

const require = createRequire(import.meta.url);
let nat: any = null;
try {
  nat = require(fileURLToPath(new URL("../../../../native/alice-say/index.js", import.meta.url)));
} catch { nat = null; }

const TEXTS = [
  "", "Hello world.", "I can see you smiling.", "He looks really focused right now.",
  "The man looks tired.", "around us all around us and around us", "Right. Right.",
  "I won't mention the time unless asked.", "I'm going to name it pong.",
  "Done — it's now in the trash.", "You sound like you're on a fantastic rollercoaster, George.",
  "I'm so glad!", "The words are: \"You are the judge, and I'm ready.\"",
  "what time is it?", "Got it, I'll keep that time in mind for any scheduling questions.",
  "[warm] Hello there friend.", "(stage direction) Hello.",
  "Mr. Smith said hi. Nice to meet Dr. Lee.", "Yeah. Yeah, that's very instagram.",
  "I'm just a computer trying to be helpful.", "I'm just a computer guy who likes rockets.",
  "I'm just an AI here to help.", "Asking if your name is Elon mid-quiz is wild.Asking if your name is Elon mid-quiz is wild.",
];

describe.skipIf(!nat)("alice-say parity with the TypeScript guards", () => {
  it("agrees on every stateless helper over the corpus", () => {
    for (const t of TEXTS) {
      expect(nat.openerKey(t), t).toBe(openerKey(t));
      expect(nat.asksForDetail(t), t).toBe(asksForDetail(t));
      expect(nat.asksForTime(t), t).toBe(asksForTime(t));
      expect(nat.collapseRepeat(t), t).toBe(collapseRepeat(t));
      expect(nat.isMetaSentence(t), t).toBe(isMetaSentence(t));
      expect(nat.isIdentityDisclaimer(t), t).toBe(isIdentityDisclaimer(t));
      expect(nat.claimsUnbackedAction(t), t).toBe(claimsUnbackedAction(t));
      expect(nat.looksLikeRequest(t), t).toBe(looksLikeRequest(t));
      expect(nat.retryNoteFor(t), t).toBe(retryNoteFor(t));
      expect(nat.ownerInThirdPerson(t), t).toBe(ownerInThirdPerson(t));
      expect(nat.toSecondPerson(t), t).toBe(toSecondPerson(t));
      expect(nat.isNarratorSentence(t), t).toBe(isNarratorSentence(t));
      expect(nat.isPurpleSentence(t), t).toBe(isPurpleSentence(t));
      expect(nat.isFillerSentence(t), t).toBe(isFillerSentence(t));
      expect(nat.isFillerOnly(t), t).toBe(isFillerOnly(t));
      expect(nat.applyPhraseRewrites(t), t).toBe(applyPhraseRewrites(t));
      expect(nat.stripTemplateTokens(t), t).toBe(stripTemplateTokens(t));
      expect(nat.classifySpeechAct(t, ""), t).toBe(classifySpeechAct(t));
      expect(nat.isViewCorrection(t), t).toBe(isViewCorrection(t));
      expect(nat.rhythmCue(t), t).toBe(rhythmCue(t));
      expect(nat.reactionKey(t), t).toBe(reactionKey(t));
      expect(nat.isReaction(t), t).toBe(isReaction(t));
      expect(nat.isNearReaction(t), t).toBe(isNearReaction(t));
      expect(nat.reactsTo(t), t).toBe(reactsTo(t));
      expect(nat.unseenClaim(t, ["screen"]), t).toBe(unseenClaim(t, ["screen"]));
      expect(nat.isFabricatedQuote(t, ["hello there"], "hi"), t).toBe(isFabricatedQuote(t, ["hello there"], "hi"));
    }
    for (const t of ["George is showing me his desktop.", "Those files are what George has saved.", "George's files are ready.", "George looks calm.", "He looks focused and George is here.", "George isn't here."]) {
      expect(nat.toSecondPerson(t, "George"), t).toBe(toSecondPerson(t, "George"));
      expect(nat.toSecondPerson(t, "Alice"), t).toBe(toSecondPerson(t, "Alice"));
    }
    expect(nat.sameSentence("hello there friend now ok", "hello there friend now ok"))
      .toBe(sameSentence("hello there friend now ok", "hello there friend now ok"));
    expect(nat.needsFillerRetry("", true, false, false, false, false))
      .toBe(needsFillerRetry("", { guardSaw: true, stepLeak: false, proactive: false, hasToolCalls: false, alreadyRetried: false }));
    for (const t of [...TEXTS, "Here's a thinking process for responding:", "Analyze the Request:", "Step 1 (Initial Reaction):", "Let me get that for you."]) {
      expect(nat.looksLikeReasoning(t), t).toBe(REASONING_OPEN.test(t.trimStart()));
      expect(nat.stripReasoning(t), t).toBe(tsStripReasoning(t));
    }
    expect(nat.stripReasoning("Here's a thinking process:\nAnalyze the Request: x\nDetermine Context: y\nFormulate a Strategy: z\nExecute Step 1 now"))
      .toBe(tsStripReasoning("Here's a thinking process:\nAnalyze the Request: x\nDetermine Context: y\nFormulate a Strategy: z\nExecute Step 1 now"));
    const T = 100_000;
    for (const [u, ended] of [["yeah", T - 300], ["Bye.", T - 800], ["hello there", T - 300], ["stop", T - 300], ["banana", T - 300], ["what is the capital of France", T - 300], ["yeah", 0]] as const) {
      expect(nat.echoGate(u, "Hello there friend", T, ended), u).toBe(echoGate(u, "Hello there friend", T, ended));
    }
  });

  it("streams identical guard output, moods, said and openers", () => {
    const scenarios: { name: string; opts: any; chunks: string[] }[] = [
      { name: "basic", opts: { userText: "hello" }, chunks: ["Hello there.", " How are you?"] },
      { name: "mood", opts: { userText: "hi" }, chunks: ["[warm] Hello you."] },
      { name: "meta", opts: { userText: "what time is it" }, chunks: ["Understood. I won't mention the time. It is noon."] },
      { name: "budget", opts: { userText: "tell me" }, chunks: ["One sentence. Two sentence. Three sentence. Four sentence. Five."] },
      { name: "second", opts: { userText: "what do you see?", liveSources: ["camera"] }, chunks: ["He looks really focused right now. He's got his glasses on."] },
      { name: "unseen", opts: { userText: "what is on screen?", liveSources: ["camera"] }, chunks: ["I can see the Instagram post. It has many likes. Nice one though."] },
      { name: "rewrite", opts: { userText: "remind me" }, chunks: ["Got it, I'll keep that time", " in mind for any scheduling questions."] },
      { name: "chars", opts: { userText: "hello" }, chunks: [..."Well hello there friend, around us all around us we go."] },
      { name: "token-leak", opts: { userText: "hi" }, chunks: ["Hello there friend.<|im_end|><|im_start|>user invented turn here"] },
      { name: "token-split", opts: { userText: "hi" }, chunks: ["Hello there friend.<|im_", "end|><|im_start|>user invented"] },
      { name: "token-emdash", opts: { userText: "hi" }, chunks: ["Hello —<|im_", "end|>junk"] },
      { name: "runaway", opts: { userText: "hi" }, chunks: Array.from({ length: 12 }, () => "yeah, ") },
      { name: "reasoning-mid", opts: { userText: "who is Alva?" }, chunks: ["Nice to talk to you. Here's a thinking process for responding: Analyze the Request now"] },
      { name: "identity-disclaimer", opts: { userText: "who are you?" }, chunks: ["I'm not you, you know. I'm just a computer trying to be helpful. I'm SpaceX Free."] },
      { name: "duplicate-no-space", opts: { userText: "hey" }, chunks: ["Asking if your name is Elon mid-quiz is wild.Asking if your name is Elon mid-quiz is wild."] },
    ];
    for (const sc of scenarios) {
      const tsMoods: string[] = [];
      const tsOpeners: string[] = [];
      const ts = new ReplyGuard({ ...sc.opts, openers: tsOpeners, onMood: (m: string) => tsMoods.push(m) });
      const natMoods: string[] = [];
      const natOpeners: string[] = [];
      const ng = createReplyGuard({ ...sc.opts, openers: natOpeners, onMood: (m: string) => natMoods.push(m) });
      for (const chunk of sc.chunks) {
        expect(ng.push(chunk), `${sc.name} push`).toBe(ts.push(chunk));
      }
      expect(ng.endStep(), `${sc.name} endStep`).toBe(ts.endStep());
      expect(ng.said, `${sc.name} said`).toBe((ts as any).said);
      expect(natMoods, `${sc.name} moods`).toEqual(tsMoods);
      ts.endTurn();
      ng.endTurn();
      expect(natOpeners, `${sc.name} openers`).toEqual(tsOpeners);
    }
  });
});
