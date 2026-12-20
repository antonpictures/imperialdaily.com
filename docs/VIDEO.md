# Video editing

Imperial Daily can turn a folder of footage into a finished video - locally,
with ffmpeg, for free. Three pieces, one engine:

- the **video-edit skill** (`services/agent/skills/video-edit/`) - what a
  character reads and follows;
- the **engine** (`services/agent/skills/video-edit/scripts/ve.py`) - the
  actual cutting, titling, scoring and encoding;
- the **`edit_video` tool** (`services/agent/src/capabilities/video.ts`) -
  runs the engine for a folder and publishes the result as a download card.

Nothing leaves the machine and the source footage is never modified:
everything lands in `<folder>/out/`.

## The engine

`python3 ve.py <command>`:

| command | what it does |
| --- | --- |
| `probe PATH...` | JSON: duration, size, fps, codecs, whether there is audio |
| `analyze FOLDER [--transcribe]` | shot changes (scdet), audio energy, beats (librosa when present), contact sheets per file, optional Whisper transcript - written to `out/analysis/analysis.json` |
| `render PLAN.json` | renders a written edit decision list |
| `auto FOLDER --brief "..."` | plans an edit from the footage and the brief, then renders it |
| `qa VIDEO` | duration, geometry, loudness (EBU R128), black holes, verdict |

Dependencies, all local: `ffmpeg`/`ffprobe` (required), Pillow (titles),
numpy (score and audio mix), and optionally librosa (beats) and Whisper
(transcript). Each missing piece degrades one feature, not the render.

### The plan

A plan is the edit decision list - JSON, written by hand or by `auto`:

```json
{
  "width": 1920, "height": 1080, "fps": 30, "duration": 60,
  "music": { "mode": "score", "bpm": 96, "hitAt": 54.5 },
  "segments": [
    { "kind": "black", "dur": 1.0 },
    { "kind": "clip", "src": "/abs/IMG_1.MOV", "in": 10.0, "out": 12.2,
      "zoom": 1.06, "focus": [0.5, 0.45], "grade": "warm" },
    { "kind": "card", "style": "hook", "lines": ["NINE DESKS."], "dur": 1.8 },
    { "kind": "card", "style": "end", "lines": ["IMPERIAL DAILY", "example.com"],
      "sub": "ONE LINE ABOUT IT", "dur": 5.5 }
  ],
  "cards": [
    { "over": true, "style": "cast", "lines": ["Alice", "Radius"], "at": 20, "dur": 4 },
    { "over": true, "style": "lower", "lines": ["SpaceX Free"], "sub": "Coding desk", "at": 26, "dur": 2 }
  ],
  "audio_bites": [
    { "src": "/abs/IMG_2.MOV", "in": 14.7, "out": 16.7, "at": 6.2, "gain": 1.15 }
  ]
}
```

- `segments` are placed by `at` (or back to back when omitted): `clip`
  (with punch-in `zoom` around `focus`, a `grade` from `warm|cool|vivid|mono|
  dim|dark`, optional `grain`, `vignette`, `speed`), `card` (`hook`, `cast`,
  `end`, `plain`, with `lines`, `sub`), or `black`.
- `cards` with `over: true` are overlays on the timeline: `lower` thirds and
  full `cast` cards, faded in and out.
- `audio_bites` pull real dialogue out of the footage and place it - the
  music ducks under each one automatically.
- `music` is the synthesized score (`score`, with the final hit at `hitAt`),
  a file (`{ "mode": "file", "path": ... }`), or `none`.

### What the render does

Each segment is normalized to one frame size and rate (scale-and-crop with
punch-in, fps conform), encoded, concatenated, overlaid with the title
layers, and muxed with the audio mix. The audio is built in numpy - the
score, the dialogue bites, ducking - then normalized to -14 LUFS / -1 dBTP
(two-pass loudnorm) and limited before the AAC encode. The final file is
H.264 + AAC with `+faststart`, plus a poster frame and `qa.json`.

## The skill

`services/agent/skills/video-edit/SKILL.md` ships to every brain, so any
character can follow it from `activate_skill`. It carries the workflow
(brief → probe → look and listen → treatment → edit → QA → deliver) and the
rules that keep an edit good (hook first, cut on motion not mid-word, vary
shot length, duck music under speech, measure loudness). Two references ride
along:

- `references/styles.md` - trailer, reel, music video, recap, talking head,
  explainer, plus the craft notes from the Anton Pictures mixer;
- `references/ffmpeg.md` - tested commands and the traps (`-t` not `-to`,
  fps conform, concat, overlays, loudnorm, Range serving).

## The tool

`edit_video` takes `folder`, `brief` and optional `style`, `durationSec`,
`aspect`, `title`, `music`, `storyboard`. It runs `ve.py auto --fast` in the
folder and publishes the MP4 (up to 500 MB) into the owner's outbox, so the
reply shows a download card with an inline player.

## One-shot requests and storyboards

A request can name places in ordinary words instead of paths:

> Create a video using the One Shot Video skill. The video is about Skydive.
> You can find the footage in my Videos folder and the storyboard in the
> Space that Jason and I share.

The **one-shot-video skill** (`services/agent/skills/one-shot-video/`) is the
playbook, and its locator resolves the words against the real filesystem -
`~/Videos` (and `~/Movies`), cloud drives and shared folders for a "Space",
the workspace, and folders named after the people mentioned:

```sh
python3 services/agent/skills/one-shot-video/scripts/one_shot.py locate "<request>" --workspace "<folder>"
# then one call, storyboard included:
python3 services/agent/skills/one-shot-video/scripts/one_shot.py build "<request>" --workspace "<folder>"
```

It never invents a path: an unresolved place is printed with what was
searched, so the agent asks one short question instead of editing the wrong
folder.

A storyboard is optional structure for `auto` (`--storyboard FILE`). It can be
Markdown/text (`# Title`, `TOTAL: 45s`, one beat per line with `0:04-0:08` or
`(2.5s)` lengths, `CARD:` for a title card) or JSON
(`{"title", "duration", "shots": [{"text", "dur", "src", "in", "out", "card"}]}`).
Beats are laid out in order and take their stated lengths; a beat naming
`src`+`in`+`out` uses exactly that piece. Without a length the beats share the
body evenly, the remaining time is filled from the best footage windows, and
the storyboard's own `TOTAL`/`duration` sets the video's length when no length
was asked. `ve.py storyboard FILE` prints what the engine reads. Details:
`services/agent/skills/one-shot-video/references/storyboard.md`.

Who can call it:

- **local / desktop**: anyone at the machine (the folder is fenced to the
  session's workspace or home);
- **hosted** (`imperialdaily.com`): only the owner's own signed-in account
  (`LOCAL_OWNER`). The tool checks this both when the tool list is built
  (`available`) and again in `execute`; every other identity keeps the
  hosted wall.

The file route (`/api/files/:token`) serves video inline and answers HTTP
byte ranges with `206`, which is what lets the player seek - and what
Safari requires before it plays at all.

## Lessons carried from the Anton Pictures mixer

The FullMoviepy PyQt mixer on the Silver drive did this work before. What
was worth keeping went into the skill and the engine:

- beat-probability cutting (on-beat vs syncopated, grouped into shots);
- music breaks snapped to subtitle gaps, intro/outro ducking;
- per-clip audio fades, randomized punch-ins;
- narration-over-music mixing with a master fade;
- Whisper subtitles with a banned-word pass, real credits cards.

What was left behind: hardcoded paths and cast, PyQt threads, scripts that
patch the mixer source in place, and `ultrafast` 24 fps renders with no QA.
The engine renders once through a filtergraph, measures its own loudness,
and checks the output before calling it done.
