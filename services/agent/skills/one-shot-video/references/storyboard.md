# Storyboard formats

A storyboard is any file that says what happens, in order. `one_shot.py`
finds one by name (`storyboard`, `shot list`, `shots`, `beats`, `treatment`,
`script`, `scene list`, `edit plan`, `outline`) and `ve.py auto --storyboard`
reads it as structure. Three shapes are read exactly; anything else is read
line by line.

## Markdown or text

```md
# Skydive

TOTAL: 45s

0:00-0:04 CARD: ABOVE THE CLOUDS
0:04-0:10 door opens, hands on the frame (3s)
- wide of the jump, plane falling away
- (2.5s) close on the altimeter
CARD: FREEFALL
goPro shot, face in the wind
landing, dust, walk toward camera
```

- `# Title` is the title (the first heading only).
- `TOTAL: 45s` (or `TOTAL: 45`) sets the video's length when no length is asked.
- `0:04-0:08 ...` gives that beat the range's length.
- `(2.5s)` anywhere in the line gives it that length.
- `CARD:` or `TITLE:` renders the beat as a title card instead of footage.
- Bullets and `1.` numbering are stripped; blank lines are skipped.

## JSON

```json
{
  "title": "Skydive",
  "duration": 45,
  "shots": [
    { "text": "plane door opens", "dur": 3 },
    { "text": "jump", "src": "clip2.mp4", "in": 4.0, "out": 7.5 },
    { "text": "ABOVE THE CLOUDS", "card": true, "dur": 1.5 }
  ]
}
```

- `shots` may also be called `beats` or `scenes`; an entry may be a plain string.
- `src` + `in` + `out` uses exactly that piece of that file (`src` relative to
  the footage folder, or absolute). Without all three, the beat picks a window
  from the footage.
- `dur` (or `duration`) is the beat's length; `card: true` (or `title`) makes
  it a title card.
- `duration` (or `total`) at the top is the whole video's length.

## What it does with the beats

Beats are laid out in order after the hook card, each taking its own length
(or an equal share of the body), then the remaining time is filled from the
footage's best windows. The end card uses the title and the brief. Nothing in
the storyboard is invented into the video: text that is not marked `CARD:` is
guidance for choosing footage, not words on screen.
