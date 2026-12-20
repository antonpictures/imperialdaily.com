# Styles: how each kind of video is built

The engine's `auto` makes a decent cut from any brief; these are the
decisions that make one style read right. All of them share the same
skeleton: hook, body, turn, end card.

## Trailer (the reference cut: Imperial Daily, 60 s)

- Three acts: **hook** (0-8 s), **roll call** (8-38 s), **pitch + end card**.
- Hook: two or three typographic cards, each 1.5-2.5 s, intercut with
  0.7-1 s face flashes. A line of dialogue over a card is a classic move.
- Roll call: one shot per subject, 2-2.5 s, cutting every other beat.
  A full cast card in the middle lists everyone at once - honest, and it
  does not pretend to label faces you cannot identify.
- Pitch: short imperative cards ("IT'S FREE", "IT CAN CALL YOU"),
  each followed by a single proof shot.
- End card: 4-6 s, name huge, one tagline, the URL in a pill.
- Score: pulse + sub drone + braam at 1/3 and 2/3 + riser into the end
  card + one hit exactly when the end card lands.
- Every shot punched in slightly (1.0-1.1x) on the subject; flash cuts
  can go tighter (1.15-1.2x).

## Reel / short (9:16, 15-45 s)

- Vertical, subject centered in the middle third; titles inside the safe
  area (top ~12%, bottom ~18%).
- First frame is the hook; no logo openers.
- Cut every 1-2 s, on the beat, with speed ramps on transitions.
- Captions word-by-word, high contrast, big - most people watch muted.
- One idea. If the brief has three, make three shorts.

## Music video

- Analyse the track first: tempo, beats, section changes (energy).
- One visual idea per section; repeat the motif when the chorus repeats.
- Cuts on beats, but let one shot breathe through a breakdown.
- Lyrics as captions if given (clean spelling, no stray punctuation).
- Beat-synced flash frames (1-3 frames) on downbeats are cheap and read
  as expensive.

## Recap / montage

- Chronological or thematic - pick one and hold it.
- The strongest 20 seconds go first (the hook), then the story.
- Keep every shot's best moment: the start of motion, the smile, the hit.
- Music carries it; keep dialogue only for 2-3 punchlines.
- Title cards separate chapters, not every clip.

## Talking head

- Cut pauses and filler first (jump cuts), then cover them: punch-in,
  b-roll, captions.
- Punch-in alternates 100% / 108-112% so a cut feels like a camera change.
- Keep the breaths; cut the silence between sentences, not inside them.
- Captions cleaned (no "um"), music very low or none.

## Explainer

- Structure: problem, one example, the method, the result.
- Screen recordings: crop to the region that matters, speed up idle parts
  (2-4x), keep the clicks at 1x.
- Text on screen states the takeaway; the voice says why.

## Craft notes worth stealing from Anton Pictures' mixer

These come from the FullMoviepy PyQt mixer (`video_mixer_app.py`) and are
worth keeping in any edit:

- **Beat-probability cutting**: on each beat choose on-beat vs syncopated
  with a probability tuned per style, and group intervals into shots -
  random but musical, not a metronome.
- **Subtitle-gap music breaks**: at ~60 s and ~120 s, cut the music at a
  natural gap between subtitle blocks (>= 3 s) so the break never lands
  mid-sentence.
- **Intro/outro ducking**: the song comes down for the first ~8 s and the
  last ~5 s, under narration.
- **Per-clip audio fades** (0.45 s in, out before the cut) so concatenated
  b-roll never pops.
- **Randomized punch-in** 1.05-1.25x per clip so a montage of similar
  shots never looks static.
- **Narration > music**: narration at 2.5x volume, music ducked, then a
  master fade.
- **Credits as a real card**, not a watermark.
