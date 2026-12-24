import { test } from "vitest";
import assert from "node:assert/strict";
import { WATCH_MAX_QUIET_MS, WATCH_MIN_GAP_MS, contentWords, looksAddressed, trackSubject, watchCommentReason } from "./watchTogether.ts";

test("content words drop filler and short words", () => {
  assert.deepEqual(contentWords("Yeah that's really something about the dinosaurs and fossils"), ["that's", "dinosaurs", "fossils"]);
});

test("subject tracking notices a new topic after enough words, not a short aside", () => {
  const a = trackSubject([], "fossil dinosaurs museum skeleton discovery");
  assert.equal(a.changed, false);
  const same = trackSubject(a.topic, "another dinosaur fossil skeleton found in the museum");
  assert.equal(same.changed, false);
  const short = trackSubject(same.topic, "oh really");
  assert.equal(short.changed, false);
  const moved = trackSubject(same.topic, "the stock market crashed after earnings report today");
  assert.equal(moved.changed, true);
});

test("pacing: not too soon, notices subject change, and never stays quiet forever", () => {
  const base = { playing: true, words: 10, lastCommentAt: 1_000_000, subjectChanged: true };
  assert.equal(watchCommentReason({ ...base, now: 1_000_000 + WATCH_MIN_GAP_MS - 1 }), null);
  assert.equal(watchCommentReason({ ...base, now: 1_000_000 + WATCH_MIN_GAP_MS }), "subject");
  assert.equal(watchCommentReason({ ...base, now: 1_000_000 + WATCH_MIN_GAP_MS, subjectChanged: false }), null);
  assert.equal(watchCommentReason({ ...base, now: 1_000_000 + WATCH_MAX_QUIET_MS, subjectChanged: false }), "quiet");
  assert.equal(watchCommentReason({ ...base, playing: false, now: 1_000_000 + WATCH_MAX_QUIET_MS }), null);
  assert.equal(watchCommentReason({ ...base, words: 1, now: 1_000_000 + WATCH_MAX_QUIET_MS }), null);
});

test("a short line meant for her is not swallowed as video audio", () => {
  assert.equal(looksAddressed("Alice, pause"), true);
  assert.equal(looksAddressed("pause the video for me please"), true);
  assert.equal(looksAddressed("press play on the video"), true);
  assert.equal(looksAddressed("play the video"), true);
  assert.equal(looksAddressed("Hey Alice, hold on a second"), true);
  // Streamer chatter and orders to another computer are video audio, not turns.
  assert.equal(looksAddressed("wait"), false);
  assert.equal(looksAddressed("Hey, hold on a second"), false);
  assert.equal(looksAddressed("Jeff are you okay?"), false);
  assert.equal(looksAddressed("Wait, what did he just say about the dorm room and the two schools that signed up"), false);
  assert.equal(looksAddressed("So at that point my roommates were kind of like, this is pretty cool"), false);
  assert.equal(looksAddressed("the consensus mechanism is honestly pretty mysterious to most people"), false);
});

test("a long line clearly speaking to a companion is not swallowed as video audio", () => {
  assert.equal(looksAddressed("hey this is George I'm 49 why can't we live forever just like you Jeff", ["jeff"]), true);
  assert.equal(looksAddressed("Jeff, why can't we live forever?", ["jeff"]), true);
  assert.equal(looksAddressed("Jeff are you okay?", ["jeff"]), false);
});
