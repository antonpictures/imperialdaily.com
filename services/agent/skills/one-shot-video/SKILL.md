---
name: one-shot-video
description: Use when one request should become a finished video - "Create a video using the One Shot Video skill. The video is about Skydive. Footage is in my Videos folder, the storyboard in the Space Jason and I share." Resolves the places named in ordinary words, follows a storyboard when there is one, and renders locally with the video-edit engine.
---

# One shot: a request becomes a video

The goal: take the whole ask in one message - subject, where the footage is,
where the storyboard is - and come back with a finished video, without making
the person repeat themselves. If a place cannot be found, say exactly what you
searched and ask one short question; never invent a path.

## First: what the request points at

```
Create a video using the One Shot Video skill. The video is about Skydive.
You can find the footage in my Videos folder and the storyboard in the Space
that Jason and I share.
```

- **Subject**: "the video is about Skydive" -> `Skydive`. It becomes the brief,
  the hook title and the end card's line.
- **"my Videos folder"**: on a Mac that is `~/Videos`, and often the footage is
  really in `~/Movies` - look in both (plus Desktop/Downloads if they said so).
- **"the Space that Jason and I share"**: a *shared place*, not a local folder
  name. Look for a storyboard in the workspace, cloud drives (`~/Library/
  CloudStorage/...`, iCloud Drive at `~/Library/Mobile Documents/com~apple~
  CloudDocs`), Dropbox, Documents and Desktop - and prefer a file inside a
  folder whose name contains the people mentioned (`Jason`). If nothing turns
  up, ask: "Where is the Space? I looked in ... - give me the folder or file."

Do it with the locator (no dependencies; it only reads the filesystem):

```sh
python3 <this skill's folder>/scripts/one_shot.py locate "Create a video about Skydive. Footage in my Videos folder, storyboard in the Space Jason and I share." --workspace "<workspace>"
```

It prints the subject, every footage folder it found, the storyboard (or its
candidates), what it searched, and what is unresolved. `--json` for machines.

## Then: edit it

1. **Read the storyboard before cutting.** A storyboard is the structure:
   shot order, lengths, on-screen titles. Open it (it is usually md/txt/json).
2. **Call `edit_video`** (when it is in your tools) ONCE:
   - `folder`: the footage folder the locator found
   - `brief`: one or two director's lines built from the subject and the
     storyboard's intent - not the raw request
   - `storyboard`: the storyboard's absolute path, when one was found
   - `durationSec`: only when the person asked for a length; a storyboard's
     own total rules otherwise
   - `title`: the subject
   Then tell them it is rendering and stop. The finished MP4 comes back as a
   download card.
3. **Or run the engine yourself** when you have a shell:
   ```sh
   python3 <this skill's folder>/scripts/one_shot.py build "<the request>" --workspace "<workspace>" --aspect 16:9
   ```
   (`--fast` for a rough cut, `--out DIR` to choose the destination.)

## Storyboard shapes it reads

- **Markdown / text**: `# Skydive` as the title, `TOTAL: 45s` for length, one
  line per beat; `0:04-0:08 wide of the plane` or `(2.5s)` sets a length;
  `CARD: READY TO JUMP` makes that beat a title card.
- **JSON**: `{"title": "Skydive", "duration": 45, "shots": [{"text": "plane door opens",
  "dur": 3}, {"src": "clip2.mp4", "in": 4.0, "out": 7.5}]}` - `src`+`in`+`out`
  is honoured exactly (relative `src` resolves against the footage folder).
- Anything else: the beats are still read line by line; unknown extras are ignored.

The full accepted shape is in `references/storyboard.md`.

## Rules

- **Never modify the source footage.** The engine writes to `<folder>/out/`.
- **Say what you could not find** and ask one question - do not silently edit
  the wrong folder, and do not pretend the storyboard was followed.
- **No storyboard?** Still make the video from the brief and the footage, and
  say the storyboard was not found.
- **No footage?** Stop and ask where the clips are; a video cannot be invented.
- **Long render**: say it is running before you start it, then deliver.

## Requirements

`ffmpeg`/`ffprobe` on the PATH (required); Pillow and numpy for titles and the
score (the engine degrades without them). No cloud, no credits, no network.
