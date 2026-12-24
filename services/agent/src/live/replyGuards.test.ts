// The exact un-human patterns from a real call, replayed through the guard.
import { expect, test } from "vitest";
import { ReplyGuard, asksForDetail, asksForTime, collapseRepeat, isMetaSentence, openerKey, sameSentence } from "./replyGuards.ts";

const turn = (openers: string[], userText: string, ...chunks: string[]): string => {
  const g = new ReplyGuard({ openers, userText });
  const said = chunks.map((c) => g.push(c)).join("") + g.endStep();
  g.endTurn();
  return said;
};

test("never opens three turns the same way", () => {
  const openers: string[] = [];
  expect(turn(openers, "hey", "Yeah, you're right - it's interesting.")).toContain("Yeah, you're right");
  expect(turn(openers, "hmm", "Yeah, you're right - that's a big topic.")).toBe("That's a big topic.");
  expect(turn(openers, "ok", "Yeah, you're right, I can check that.")).toBe("I can check that.");
  expect(openers).toEqual([openerKey("Yeah, you're right - it's interesting."), openerKey("That's a big topic."), openerKey("I can check that.")]);
});

test("a mood tag is shown, never spoken or stored — even split across chunks", () => {
  const moods: string[] = [];
  const g = new ReplyGuard({ openers: [], userText: "hi", onMood: (m) => { moods.push(m); } });
  const said = g.push("[war") + g.push("m] Hey, good to see you. Nice screen.") + g.endStep();
  g.endTurn();
  expect(moods).toEqual(["warm"]);
  expect(said).toBe("Hey, good to see you. Nice screen.");
  expect(said).not.toContain("[");
});

test("an unknown bracket word is not a mood and survives the hold", () => {
  const moods: string[] = [];
  const g = new ReplyGuard({ openers: [], userText: "hi", onMood: (m) => { moods.push(m); } });
  const said = g.push("[note] One thing to tell you here now.") + g.endStep();
  expect(moods).toEqual([]);
  expect(said).toContain("One thing");
});

test("a stage direction is never read aloud", () => {
  expect(turn([], "wow", "(A little gasp, impressed) Wow, look at that whole screen!")).toBe("Wow, look at that whole screen!");
});

test("an identity disclaimer is never spoken", () => {
  expect(turn([], "who are you?", "I'm not you, you know. I'm just a computer trying to be helpful.")).toBe("I'm not you, you know.");
  expect(turn([], "who are you?", "I'm just an AI here to help. I'm SpaceX Free.")).toBe("I'm SpaceX Free.");
  expect(isMetaSentence("I'm just a computer trying to be helpful.")).toBe(true);
  expect(isMetaSentence("I'm just a computer guy who likes rockets.")).toBe(false);
});

test("a back-to-back repeated sentence, even without a space, is said once", () => {
  const s = "Asking if your name is Elon mid-quiz is wild.Asking if your name is Elon mid-quiz is wild.";
  expect(collapseRepeat(s)).toBe("Asking if your name is Elon mid-quiz is wild.");
  expect(turn([], "hey", s)).toBe("Asking if your name is Elon mid-quiz is wild.");
});

test("the language-model disclaimer becomes one human line", () => {
  const said = turn([], "do you have feelings?", "I'm a language model, so I don't experience feelings in the human sense. I don't feel happy or sad.");
  expect(said.startsWith("I don't have feelings like you do.")).toBe(true);
  expect(said).not.toContain("language model");
});

test("a volunteered clock reading is not repeated, but an asked one is", () => {
  expect(turn([], "tell me about bitcoin", "Time is 1:54 PM on Tuesday, December 8, 2026. Things move fast.")).toBe("Things move fast.");
  expect(asksForTime("what time is it?")).toBe(true);
  expect(turn([], "what time is it?", "It is now 1:54 PM on Tuesday, December 8, 2026.")).toContain("1:54 PM");
  expect(turn([], "thanks", "George, I remember that time is 3:54 PM on Tuesday. I won't mention the time unless you ask.")).toBe("");
});

test("instruction-echo acknowledgments are dropped, content survives — the exact loop string", () => {
  const said = turn([], "look at my screen",
    "Understood. I will use that time only to work out times you mention like \"at 6pm\" and won't read it out unless you ask for it. Nice screen though.");
  expect(said).toBe("Nice screen though.");
  expect(isMetaSentence("I won't read it out unless you ask.")).toBe(true);
  expect(isMetaSentence("I'll keep that photo safe for you.")).toBe(false);
  expect(isMetaSentence("I won't mention your name again, promise.")).toBe(false);
});

test("a meta sentence split across chunks is held, then dropped whole", () => {
  const said = turn([], "look at my screen",
    "Understood. I will use that time only to work out times you mention like ",
    "\"at 6pm\" and won't read it out unless you ask for it. ",
    "Great lighting today.");
  expect(said).toBe("Great lighting today.");
});

test("the mention loop replays to silence, then to content", () => {
  expect(turn([], "thanks", "Got it. I won't mention the time unless you ask.")).toBe("");
  expect(turn([], "you don't need to mention that", "Understood. I won't mention it again. Anyway, lovely photo.")).toBe("Anyway, lovely photo.");
  // A bare ack in front of real content is kept: it is the answer's opener, not a policy.
  expect(turn([], "done?", "Got it. The file is ready now.")).toBe("Got it. The file is ready now.");
});

test("a scene description already said is not said again; a reaction is answered first", () => {
  const recent = ["She's in a black bikini, lying down in the grass, looking down at her phone.", "The post is from @chixit."];
  const g = new ReplyGuard({ openers: [], userText: "I would like to tap on that", recentSentences: recent });
  const said = g.push("She's in a black bikini, lying down in the grass, looking down at her phone. Go on then.") + g.endStep();
  expect(said).toBe("Go on then.");
  // A pure description opener in front of a reaction is dropped...
  const g2 = new ReplyGuard({ openers: [], userText: "I am stroking and absorbed by her", recentSentences: [] });
  expect(g2.push("I can see her lying in the field. Tell me more about that curve.") + g2.endStep()).toBe("Tell me more about that curve.");
  // ...but a lone description is kept: something beats silence.
  const g3 = new ReplyGuard({ openers: [], userText: "I am here", recentSentences: [] });
  expect(g3.push("I can see her lying in the field.") + g3.endStep()).toBe("I can see her lying in the field.");
  expect(sameSentence("She's in a black bikini, lying down in the grass, looking down at her phone", recent[0]!)).toBe(true);
  expect(sameSentence("Go on then", recent[0]!)).toBe(false);
});

test("a seeing-claim about a source that is off is dropped, live ones stay", () => {
  const off = new ReplyGuard({ openers: [], userText: "what's on my screen right now?", liveSources: [] });
  expect(off.push("I'm seeing the Instagram page for chixit. The share is off, so that's from memory.") + off.endStep())
    .toBe("The share is off, so that's from memory.");
  const on = new ReplyGuard({ openers: [], userText: "what's on my screen right now?", liveSources: ["screen"] });
  expect(on.push("I'm seeing the Instagram page for chixit.") + on.endStep()).toBe("I'm seeing the Instagram page for chixit.");
});

test("a repeated sight announcement is cut when content follows; a lone one stands whole", () => {
  expect(openerKey("I see a woman in a gray sweater.")).toBe("i see");
  expect(openerKey("I can see her smile.")).toBe("i see");
  const openers: string[] = [];
  const first = new ReplyGuard({ openers, userText: "that one", liveSources: ["screen"] });
  expect(first.push("I see a woman in a gray sweater.") + first.endStep()).toBe("I see a woman in a gray sweater.");
  first.endTurn();
  expect(openers).toEqual(["i see"]);
  const second = new ReplyGuard({ openers, userText: "that one", liveSources: ["screen"] });
  expect(second.push("I can see her smile. That smile is what got me.") + second.endStep()).toBe("That smile is what got me.");
});

test("stops speaking after the voice budget, and a new step gets a new budget", () => {
  const openers: string[] = [];
  const g = new ReplyGuard({ openers, userText: "hi" });
  const first = g.push("One thing. A second thing. A third thing. A fourth thing.") + g.endStep();
  expect(first).toBe("One thing. A second thing. A third thing.");
  const second = g.push("Next answer.") + g.endStep();
  expect(second).toBe("Next answer.");
  g.endTurn();
});

test("a request for detail relaxes the budget", () => {
  expect(asksForDetail("explain in detail")).toBe(true);
  expect(asksForDetail("hi")).toBe(false);
  const g = new ReplyGuard({ openers: [], userText: "walk me through it" });
  expect(g.push("One. Two. Three. Four. Five. Six.") + g.endStep()).toBe("One. Two. Three. Four. Five.");
});

test("a phrase repeated with one filler word is said once", () => {
  expect(collapseText("changing everything around us all around us and everyone else")).toBe("changing everything around us and everyone else");
});

// collapseRepeat works on the tail, so give it enough trailing text to settle.
function collapseText(s: string): string {
  const g = new ReplyGuard({ openers: [], userText: "hi" });
  return g.push(s) + g.endStep();
}

test("a bare ack the next sentence opens the same way as is dropped — \"Yeah. Yeah, that's very instagram.\"", () => {
  expect(turn([], "oh god look at that body", "Yeah. Yeah, that's very instagram.")).toBe("Yeah, that's very instagram.");
  expect(turn([], "right", "Right. Right, she's having a great time.")).toBe("Right, she's having a great time.");
  // A lone ack with nothing after it still stands: silence is worse.
  expect(turn([], "hi", "Yeah.")).toBe("Yeah.");
  // An ack whose next sentence opens differently is real speech.
  expect(turn([], "hi", "Yeah, that outfit works.")).toBe("Yeah, that outfit works.");
});

test("a short sentence stuttered twice is said once", () => {
  expect(turn([], "wow", "Right. Right. That runway look is something.")).toBe("Right. That runway look is something.");
  expect(turn([], "wow", "She is smiling. She is smiling.")).toBe("She is smiling.");
  // Long sentences are not collapsed: same words, different length is content.
  expect(turn([], "wow", "She is smiling at the camera. She is smiling at the camera tonight.")).toContain("She is smiling at the camera.");
});

test("narrator summaries and purple flourishes are dropped as leads", async () => {
  const { isNarratorSentence, isPurpleSentence } = await import("./replyGuards.ts");
  expect(isNarratorSentence("You sound like you're on a rollercoaster, George.")).toBe(true);
  expect(isNarratorSentence("Based on the sound of that, I'd say you're doing well.")).toBe(true);
  expect(isNarratorSentence("That curve is something tonight.")).toBe(false);
  expect(isPurpleSentence("Then tell me, you glorious thing!")).toBe(true);
  expect(isPurpleSentence("That curve is something tonight.")).toBe(false);
  const g = new ReplyGuard({ openers: [], userText: "I feel amazing right now" });
  expect(g.push("You sound like you're on a fantastic rollercoaster, George. That rhythm you described is yours to set.") + g.endStep())
    .toBe("That rhythm you described is yours to set.");
  const g2 = new ReplyGuard({ openers: [], userText: "I don't dare to say it" });
  expect(g2.push("Then tell me, you glorious thing! I'm ready when you are.") + g2.endStep()).toBe("I'm ready when you are.");
  // Alone, a narrator line says nothing: dropped whole.
  const g3 = new ReplyGuard({ openers: [], userText: "I feel amazing" });
  expect(g3.push("Well, based on the sound of that and your recent descriptions, I'd say you're definitely going places, George.") + g3.endStep()).toBe("");
});

test("scene filler is held, then dropped; outside a scene it stands", async () => {
  const { isFillerOnly, needsFillerRetry } = await import("./replyGuards.ts");
  expect(isFillerOnly("I'm so glad!")).toBe(true);
  expect(isFillerOnly("What's on your mind?")).toBe(true);
  expect(isFillerOnly("I'm so glad! That curve is something.")).toBe(false);
  expect(isFillerOnly("That curve is something.")).toBe(false);
  const scene = new ReplyGuard({ openers: [], userText: "oh my god, I love it", scene: true, maxSentences: 1 });
  expect(scene.push("I'm so glad!") + scene.endStep()).toBe("");
  const sceneLead = new ReplyGuard({ openers: [], userText: "oh god look at that", scene: true });
  expect(sceneLead.push("I'm so glad! That curve is something tonight.") + sceneLead.endStep()).toBe("That curve is something tonight.");
  // A lone bare ack is still real speech, even in a scene.
  const ack = new ReplyGuard({ openers: [], userText: "just like me", scene: true, maxSentences: 1 });
  expect(ack.push("Yeah.") + ack.endStep()).toBe("Yeah.");
  // Without the scene flag the same glad line is kept (silence is worse).
  expect(turn([], "hi", "I'm so glad!")).toBe("I'm so glad!");
  // Retry predicate: only words the guard saw and rejected, once.
  const base = { guardSaw: true, stepLeak: false, proactive: false, hasToolCalls: false, alreadyRetried: false };
  expect(needsFillerRetry("", base)).toBe(true);
  expect(needsFillerRetry("words", base)).toBe(false);
  expect(needsFillerRetry("", { ...base, guardSaw: false })).toBe(false);
  expect(needsFillerRetry("", { ...base, stepLeak: true })).toBe(false);
  expect(needsFillerRetry("", { ...base, hasToolCalls: true })).toBe(false);
  expect(needsFillerRetry("", { ...base, alreadyRetried: true })).toBe(false);
});

test("a filler starter opening recent turns is stripped, breaking the streak", () => {
  const openers: string[] = [];
  expect(turn(openers, "look at her", "Well, that curve is something.")).toBe("Well, that curve is something.");
  // From the second recent "Well," on, the starter itself goes — the words
  // after it are the content, as with the exact-opener rule.
  expect(turn(openers, "and then", "Well, what's on your mind?")).toBe("What's on your mind?");
  expect(turn(openers, "go on", "Well, looking at her is easy tonight.")).toBe("Looking at her is easy tonight.");
  expect(openers.map((k) => k.split(" ")[0])).toEqual(["well", "what's", "looking"]);
});

test("the owner's name is capped per reply and not said back-to-back", () => {
  const many = new ReplyGuard({ openers: [], userText: "describe her", ownerName: "George" });
  const said = many.push("George, George, look at that curve, George.") + many.endStep();
  expect(said.match(/\bGeorge\b/g)).toHaveLength(1);
  expect(said).toContain("look at that curve");
  const recent = new ReplyGuard({ openers: [], userText: "I feel amazing right now", ownerName: "George", ownerNameRecently: true });
  expect(recent.push("That curve, George, is something else tonight.") + recent.endStep()).toBe("That curve is something else tonight.");
  // A turn about himself may use the name once.
  const self = new ReplyGuard({ openers: [], userText: "how do I look", ownerName: "George", ownerNameRecently: true });
  expect(self.push("You look calm, George, tonight.") + self.endStep()).toBe("You look calm, George, tonight.");
  // No owner configured: nothing is capped.
  expect(turn([], "hi", "George, George, look at that.")).toBe("George, George, look at that.");
});

test("a fabricated self-quote is dropped; a real one stands", async () => {
  const { isFabricatedQuote } = await import("./replyGuards.ts");
  const recent = ["Don't hold back, I'll tell you the nasty, I promise I won't judge.", "You are my Judge."];
  expect(isFabricatedQuote('The words are: "You are the judge, and I\'m ready to deliver the verdict."', recent, "What are the words?")).toBe(true);
  expect(isFabricatedQuote('You said "I promise I won\'t judge" earlier.', recent, "hi")).toBe(false);
  expect(isFabricatedQuote("The handle on screen is @alvainga.", recent, "hi")).toBe(false);
  const g = new ReplyGuard({ openers: [], userText: "What are the words?", recentTexts: recent, liveSources: ["screen"] });
  const said = g.push('The words are: "You are the judge, and I\'m ready to deliver the verdict." I can see her right there on the shared screen.') + g.endStep();
  expect(said).toBe("I can see her right there on the shared screen.");
  expect(said).not.toContain("verdict");
});

test("an unbacked action claim is recognized, in every tense", async () => {
  const { claimsUnbackedAction, looksLikeRequest } = await import("./replyGuards.ts");
  for (const said of [
    "I'm moving the Pong folder to the trash now.",
    "I'll delete that folder.",
    "I deleted the folder.",
    "Let me delete it.",
  ]) expect(claimsUnbackedAction(said), said).toBe(true);
  expect(claimsUnbackedAction("That folder is on your desktop.")).toBe(false);
  expect(claimsUnbackedAction("I can definitely take care of that.")).toBe(false);
  expect(claimsUnbackedAction("Done — it's now in .alice-trash inside your workspace.")).toBe(true);
  expect(claimsUnbackedAction("That is Ronald Death's stuff, deleted.")).toBe(true);
  expect(claimsUnbackedAction("I can certainly build a single HTML file for you.")).toBe(true);
  expect(claimsUnbackedAction("I'm going to name it pong.")).toBe(true);
  expect(looksLikeRequest("delete the Pong folder from desktop")).toBe(true);
  expect(looksLikeRequest("what is the weather today")).toBe(false);
});

test("phrase rewrite swaps 'keep that time in mind for any scheduling questions' variants", async () => {
  const { PhraseRewriteFilter, applyPhraseRewrites } = await import("./replyGuards.ts");
  const full = "Got it, I'll keep that time in mind for any scheduling questions.";
  expect(applyPhraseRewrites(full)).toBe("Got it, I'll keep that time in mind.");
  // streamed one character at a time
  const f = new PhraseRewriteFilter();
  let out = "";
  for (const ch of full) out += f.push(ch);
  out += f.flush();
  expect(out).toBe("Got it, I'll keep that time in mind.");
  // streamed in random chunks
  const g = new PhraseRewriteFilter();
  let out2 = "";
  let i = 0;
  while (i < full.length) { const n = 1 + ((i * 7) % 5); out2 += g.push(full.slice(i, i + n)); i += n; }
  out2 += g.flush();
  expect(out2).toBe("Got it, I'll keep that time in mind.");
});

test("retry note names write_file for a file-producing request", async () => {
  const { retryNoteFor } = await import("./replyGuards.ts");
  expect(retryNoteFor("create a pong game html on our desktop")).toContain("write_file");
  expect(retryNoteFor("create a pong game html on our desktop")).toContain("Desktop/");
  expect(retryNoteFor("delete the folder")).not.toContain("write_file");
});

test("the man on the live camera is 'you', never 'he' — every sentence, not just the lead", async () => {
  const { ownerInThirdPerson, toSecondPerson } = await import("./replyGuards.ts");
  const said = "He looks really focused right now, looking directly at the camera. He seems pretty serious, but maybe a little thoughtful. He's got his glasses on, and he seems pretty relaxed, sitting there in what looks like a kitchen.";
  expect(ownerInThirdPerson("He looks really focused right now.")).toBe(true);
  expect(toSecondPerson("He's got his glasses on.")).toBe("You've got your glasses on.");
  expect(toSecondPerson("I can see you in the kitchen, and he looks really relaxed.")).toBe("I can see you in the kitchen, and you look really relaxed.");
  const g = new ReplyGuard({ openers: [], userText: "what can you see now?", liveSources: ["camera"] });
  let out = "";
  for (const ch of said) out += g.push(ch);
  out += g.endStep();
  expect(out).not.toMatch(/\b(?:he|him|his)\b/i);
  expect(out).toContain("You look really focused");
  expect(out).toContain("You've got your glasses on");
  expect(out).toContain("you seem pretty relaxed");

  // A man in the shared screen is someone else; so is a woman in the room.
  expect(toSecondPerson("He's in the Instagram post with the glasses on.")).toBe("He's in the Instagram post with the glasses on.");
  expect(toSecondPerson("She looks focused in the kitchen.")).toBe("She looks focused in the kitchen.");
  const screenOnly = new ReplyGuard({ openers: [], userText: "who is that?", liveSources: ["screen"] });
  expect(screenOnly.push("He looks focused in that post.") + screenOnly.endStep()).toContain("He looks focused");
  // A turn about who he is or how he looks is not a stranger description.
  const self = new ReplyGuard({ openers: [], userText: "how do I look?", liveSources: ["camera"] });
  expect(self.push("He looks calm tonight.") + self.endStep()).toBe("He looks calm tonight.");
  // A sentence about the word "person" is not a sentence about him.
  expect(toSecondPerson("The person I was referring to is you.")).toBe("The person I was referring to is you.");
});

test("the owner's name or the transcript on the shared screen is 'you', never a third person", async () => {
  const { ReplyGuard, toSecondPerson } = await import("./replyGuards.ts");
  // The owner's own name said back in the third person is still him.
  expect(toSecondPerson("George is showing me his desktop.", "George")).toBe("You are showing me your desktop.");
  expect(toSecondPerson("Those files are what George has saved.", "George")).toBe("Those files are what you have saved.");
  expect(toSecondPerson("George's files are ready.", "George")).toBe("Your files are ready.");
  // The shared screen can be this app's own transcript, with no camera live.
  const g = new ReplyGuard({ openers: [], userText: "what's on my screen?", liveSources: ["screen"], ownerName: "George" });
  const said = g.push("George is showing me his desktop. Those files are what George has saved. ") + g.endStep();
  expect(said).not.toMatch(/\bGeorge\b/);
  expect(said).toContain("You are showing me your desktop.");
  expect(said).toContain("what you have saved");
  // A person in a post or photo on the screen is someone else and stays as said.
  expect(toSecondPerson("He is in that post.")).toBe("He is in that post.");
  // With neither camera nor screen live, his name is not rewritten.
  const plain = new ReplyGuard({ openers: [], userText: "hello", ownerName: "George" });
  expect(plain.push("George is showing me his desktop.") + plain.endStep()).toBe("George is showing me his desktop.");
});

test("the owner's stated name is read from their own words", async () => {
  const { ownerNameFrom } = await import("../memory/notes.ts");
  expect(ownerNameFrom("my name is george")).toBe("george");
  expect(ownerNameFrom("My name is George, nice to meet you")).toBe("George");
  expect(ownerNameFrom("call me Geo")).toBe("Geo");
  expect(ownerNameFrom("alva is on our screen")).toBe(null);
  expect(ownerNameFrom("what is the weather")).toBe(null);
});

test("leaked chat-template tokens truncate speech, even split across chunks", async () => {
  const { ReplyGuard, stripTemplateTokens } = await import("./replyGuards.ts");
  expect(stripTemplateTokens("Hello there.<|im_end|><|im_start|>user invented")).toBe("Hello there.");
  expect(stripTemplateTokens("plain text")).toBe("plain text");

  // Whole token in one chunk: the invented next turn never reaches speech.
  const g1 = new ReplyGuard({ openers: [], userText: "hi" });
  const out1 = g1.push("Hello there friend.<|im_end|><|im_start|>user invented turn") + g1.endStep();
  expect(out1).toContain("Hello there friend.");
  expect(out1).not.toContain("invented");

  // Token split across chunks: the partial prefix is held, then dropped.
  const g2 = new ReplyGuard({ openers: [], userText: "hi" });
  const out2 = g2.push("Hello there friend.<|im_") + g2.push("end|><|im_start|>user invented") + g2.endStep();
  expect(out2).toContain("Hello there friend.");
  expect(out2).not.toContain("invented");
  expect(out2).not.toContain("<|");

  // A trailing partial token at step end is debris, not speech.
  const g3 = new ReplyGuard({ openers: [], userText: "hi" });
  const out3 = g3.push("Hello there friend<|im_") + g3.endStep();
  expect(out3).toContain("Hello there friend");
  expect(out3).not.toContain("<|");

  // Multibyte tail before a split token: no boundary slicing panic (Rust
  // regression), and the token still truncates.
  const g4 = new ReplyGuard({ openers: [], userText: "hi" });
  const out4 = g4.push("Hello —<|im_") + g4.push("end|>junk") + g4.endStep();
  expect(out4).toContain("Hello —");
  expect(out4).not.toContain("junk");
});

test("echo gate drops short echoes after playback, never control or content", async () => {
  const { echoGate } = await import("./replyGuards.ts");
  const recent = "Hello there friend";
  const t = 100_000;
  expect(echoGate("yeah", recent, t, 0)).toBe(false); // no playback reported
  expect(echoGate("yeah", recent, t, t - 5_000)).toBe(false); // stale
  expect(echoGate("yeah", recent, t, t - 300)).toBe(true); // bare echo
  expect(echoGate("Bye.", recent, t, t - 800)).toBe(true);
  expect(echoGate("hello there", recent, t, t - 300)).toBe(true); // fragment of her speech
  expect(echoGate("stop", recent, t, t - 300)).toBe(false); // control always passes
  expect(echoGate("wait a moment please", recent, t, t - 300)).toBe(false);
  expect(echoGate("what is the capital of France", recent, t, t - 300)).toBe(false); // real content
  expect(echoGate("banana", recent, t, t - 300)).toBe(false); // unrelated short word
});

test("a reasoning scaffold after real speech is cut, never spoken", async () => {
  const { ReplyGuard } = await import("./replyGuards.ts");
  const { stripReasoning, REASONING_OPEN } = await import("../memory/recall.ts");
  expect(REASONING_OPEN.test("Here's a thinking process for responding:")).toBe(true);
  expect(stripReasoning("Here's a thinking process:\nAnalyze the Request: x\nDetermine Context: y\nFormulate a Strategy: z\nExecute Step 1 now")).toBe("");
  expect(stripReasoning("Analyze the Request: x\nFinal answer: She is on your screen.")).toBe("She is on your screen.");
  expect(stripReasoning("Hello there friend.")).toBe("Hello there friend.");

  const g = new ReplyGuard({ openers: [], userText: "who is Alva?" });
  const out = g.push("Nice to talk to you. Here's a thinking process for responding: Analyze the Request now") + g.endStep();
  expect(out).toContain("Nice to talk to you.");
  expect(out).not.toContain("thinking process");
  expect(out).not.toContain("Analyze");
});

test("a repetition runaway collapses to three and cuts at eight", async () => {
  const { ReplyGuard } = await import("./replyGuards.ts");
  const g = new ReplyGuard({ openers: [], userText: "hi" });
  let out = "";
  for (let i = 0; i < 30; i++) out += g.push("yeah, ");
  out += g.endStep();
  expect(out.toLowerCase().match(/yeah/g)?.length ?? 0).toBeLessThanOrEqual(3);
  // Sentence terminators reset the run: ordinary repeats survive.
  const g2 = new ReplyGuard({ openers: [], userText: "hi" });
  const out2 = g2.push("Yes. Yes we can. Yes indeed it works fine today.") + g2.endStep();
  expect(out2).toContain("Yes");
  expect(out2).toContain("Yes we can");
});

// The model leaked its "Thinking Process" as normal reply text (seen in the
// app). The guard must never let it reach the transcript or the voice — in
// any of the shapes it actually arrived in, and never cutting real speech.
test("a leaked thinking block is never spoken, in every shape it arrives", () => {
  const leaked = (text: string) => {
    const g = new ReplyGuard({ openers: [], userText: "hi" });
    return g.push(text) + g.endStep();
  };
  expect(leaked("Thinking Process:\n\nAnalyze the user's request: the user is asking about Bitcoin.\n\nYeah.")).not.toMatch(/Thinking|Analyze/);
  expect(leaked("**Thinking Process:**\n\nAnalyze the request.\n\nYeah.")).not.toMatch(/Thinking|Analyze/);
  expect(leaked("## Thinking\n\nAnalyze the request.\n\nYeah.")).not.toMatch(/Thinking|Analyze/);
  expect(leaked("Thinking:\n\nActually the price is 46000.\n\nHere it is.")).not.toMatch(/Thinking|Actually/);
  // Plain speech that happens to open with the verb is not a scaffold.
  expect(leaked("Thinking about it, I think that works.")).toContain("Thinking about it");
});

// Leak batch 2: the same outline, new labels, sign-off headings, and the draft
// printed twice. The addon is the live path, so run both: the TS guard here and
// the Rust guard through the same seam the session uses.
test("the later outline labels and sign-off headings never reach the voice", async () => {
  const { createReplyGuard } = await import("./nativeSay.ts");
  const shapes = [
    "Execution plan:\n\nSay something in character.",
    "Identify the request: George asks.\n\nDetermine the output.",
    "## Thinking\n\nAnalyze the request.",
    "Recall constraints: no visuals.\n\nFinal Polish: Sure thing.",
  ];
  for (const text of shapes) {
    const g = createReplyGuard({ openers: [], userText: "hi", recentSentences: [], recentTexts: [], liveSources: [] });
    expect((g.push(text) + g.endStep()).trim()).toBe("");
  }
  // A sign-off heading is the mark: the line after it is the answer.
  const g = createReplyGuard({ openers: [], userText: "hi", recentSentences: [], recentTexts: [], liveSources: [] });
  const said = g.push("Thinking Process:\n\nAnalyze the Request: x.\n\nFinal Output Generation:\n\nGot it. I won't describe what I don't see.") + g.endStep();
  expect(said).not.toMatch(/Thinking|Analyze|Generation/);
});

test("a claimed roster change with no tool behind it is caught", async () => {
  const { claimsUnbackedAction, looksLikeRequest } = await import("./replyGuards.ts");
  for (const said of [
    "So Carlton is officially brought on the call.",
    "I already did add him to the roster!",
    "He's on the call now.",
    "Carlton joined the call.",
    "I'll bring Carlton on.",
    "I can add him to the call.",
  ]) expect(claimsUnbackedAction(said), said).toBe(true);
  // Ordinary talk about the call is not a claim, and "add"/"put" outside the
  // roster must never buy a second model call.
  expect(claimsUnbackedAction("Want me to bring anyone else on?")).toBe(false);
  expect(claimsUnbackedAction("We're talking about Carlton.")).toBe(false);
  expect(claimsUnbackedAction("I'll add that to my notes.")).toBe(false);
  expect(claimsUnbackedAction("Let me put it another way.")).toBe(false);
  expect(claimsUnbackedAction("I can bring that up later.")).toBe(false);
  // The user asking for the roster change counts as the request it backs.
  for (const asked of ["Bring Carlton on.", "add him to the call", "kick Carlton off the call"]) expect(looksLikeRequest(asked), asked).toBe(true);
});

// Seen in a call: the model read its own persona layer back out loud
// ("me to adopt the persona of Ioan… The instruction") instead of answering.
test("the persona layer read back is never spoken", async () => {
  const { createReplyGuard } = await import("./nativeSay.ts");
  const leak = "me to adopt the persona of Ioan, the markets desk of the Imperial Daily, on a live voice call. The instruction";
  const g = createReplyGuard({ openers: [], userText: "hey", recentSentences: [], recentTexts: [], liveSources: [] });
  expect((g.push(leak) + g.endStep()).trim()).toBe("");
  // And real speech from the same voice is untouched.
  const g2 = createReplyGuard({ openers: [], userText: "hey", recentSentences: [], recentTexts: [], liveSources: [] });
  expect(g2.push("Hey George, Ioan here. What are we looking at?") + g2.endStep()).toContain("Ioan here");
});

// Seen in a call: Maria's greeting carried a stage direction about her own
// voice, mid-reply, and named herself in the third person ("I'm so glad you
// want to speak with Maria. (Maria's voice is warm and quick) …"). The lead
// strips in decidePrefix cannot reach either shape.
test("a mid-reply voice stage direction is dropped, never spoken", async () => {
  const { createReplyGuard } = await import("./nativeSay.ts");
  for (const make of [
    () => new ReplyGuard({ openers: [], userText: "Maria", speakerName: "Maria" }),
    () => createReplyGuard({ openers: [], userText: "Maria", speakerName: "Maria" }),
  ]) {
    const g = make();
    const said = g.push("I'm so glad you want to speak with Maria. (Maria's voice is warm and quick) Oh, George, hello.") + g.endStep();
    expect(said.trim()).toBe("I'm so glad you want to speak with me. Oh, George, hello.");
  }
});

test("the host naming a guest in the third person stands untouched", async () => {
  const { createReplyGuard } = await import("./nativeSay.ts");
  const g = createReplyGuard({ openers: [], userText: "bring Maria", speakerName: "Alice" });
  const said = g.push("I'm so glad you want to speak with Maria. She is ready when you are.") + g.endStep();
  expect(said).toContain("speak with Maria");
});

test("a voice parenthetical is dropped even with no speaker known", () => {
  const g = new ReplyGuard({ openers: [], userText: "hi" });
  const said = g.push("Hello there. (warm tone) Nice to see you.") + g.endStep();
  expect(said).not.toContain("warm tone");
  expect(said).toContain("Hello there.");
});

// Seen in a call: Carlton, asked to ask himself a question, stepped outside
// his own skin — "What do you want to ask Carlton about?"
test("the speaker asking to be asked says \"ask me\", not their own name", async () => {
  const { createReplyGuard } = await import("./nativeSay.ts");
  for (const make of [
    () => new ReplyGuard({ openers: [], userText: "ask Carlton", speakerName: "Carlton" }),
    () => createReplyGuard({ openers: [], userText: "ask Carlton", speakerName: "Carlton" }),
  ]) {
    const g = make();
    const said = g.push("Yeah, I can do that. What do you want to ask Carlton about?") + g.endStep();
    expect(said.trim()).toBe("Yeah, I can do that. What do you want to ask me about?");
  }
  // The host naming a guest is untouched.
  const host = createReplyGuard({ openers: [], userText: "ask Carlton", speakerName: "Alice" });
  expect((host.push("Ask Carlton about prices.") + host.endStep()).trim()).toBe("Ask Carlton about prices.");
});
