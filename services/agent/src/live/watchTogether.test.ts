import { test } from "vitest";
import assert from "node:assert/strict";
import { capWatchComment, isWatchQuiet, sameWatchRemark, stripQuietMarker, watchTurnPrompt } from "./watchTogether.ts";

test("explicit quiet markers are silent, real comments are not", () => {
  for (const t of ["", "   ", "[quiet]", "quiet.", "[silent]", "PASS", "nothing"]) assert.equal(isWatchQuiet(t), true, t);
  assert.equal(isWatchQuiet("That's interesting — they're talking about the same fossil site."), false);
});

test("a quiet marker prefixed to a real comment is stripped, not spoken", () => {
  assert.equal(stripQuietMarker("[quiet] Actually, look at that diagram."), "Actually, look at that diagram.");
  assert.equal(stripQuietMarker("quiet: the same fossil again"), "the same fossil again");
  // The model also drops the brackets: "quiet Right." must not be spoken.
  assert.equal(stripQuietMarker("quiet Right. The live webcam shows him."), "Right. The live webcam shows him.");
  assert.equal(isWatchQuiet("quiet"), true);
  // An ordinary sentence that merely starts with a marker word keeps it.
  assert.equal(stripQuietMarker("Nothing burger, huh?"), "Nothing burger, huh?");
  assert.equal(isWatchQuiet("[quiet] Actually, look at that diagram."), false);
});

test("a watch comment is capped to two sentences and an exact repeat is caught", () => {
  assert.equal(capWatchComment("Yeah, that settles it for now: he posted it again today. That makes sense - it's filler. And here's a third sentence that rambled on."),
    "Yeah, that settles it for now: he posted it again today. That makes sense - it's filler.");
  assert.equal(capWatchComment("One short sentence"), "One short sentence");
  assert.equal(sameWatchRemark("That's a wild claim!", "that's a wild claim"), true);
  assert.equal(sameWatchRemark("That's a wild claim!", "That's another wild claim!"), false);
});

test("watch prompt includes the transcript, elapsed time and moment reason", () => {
  const p = watchTurnPrompt("They found a blue feather inside a mammoth tusk.", 24_000, "subject");
  assert.match(p, /WATCHING A VIDEO TOGETHER/);
  assert.match(p, /blue feather/);
  assert.match(p, /24s/);
  assert.match(p, /\[quiet\]/);
  const quiet = watchTurnPrompt("still talking about the same fossil", 51_000, "quiet");
  assert.match(quiet, /do not stay silent/);
});

test("watch prompt carries what landed for this viewer before", () => {
  const p = watchTurnPrompt("Bitcoin governance again.", 30_000, "subject", { liked: ["governance", "consensus"], disliked: ["ad reads"] });
  assert.match(p, /governance, consensus landed/);
  assert.match(p, /ad reads got no reaction/);
  const plain = watchTurnPrompt("Bitcoin governance again.", 30_000, "subject");
  assert.doesNotMatch(plain, /What you have learned/);
});
