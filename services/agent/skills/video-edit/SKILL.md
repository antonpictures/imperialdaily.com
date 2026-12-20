---
name: video-edit
description: Use when the user asks to edit, cut, produce or finish a video from footage in a folder - a trailer, reel, short, music video, recap, montage, vlog, or "edit this video" with a brief. Local and free: ffmpeg, titles, captions, music, QA.
---

# Editing a video from a folder of footage

The goal: a finished, watchable video - cut, titled, sounded and checked -
made on this machine from the footage the user already has. No cloud, no
credits, and the original files are never touched.

## What you edit with

- **`edit_video` tool** (when it is in your tool list): one call takes a
  folder and a brief, renders the edit locally and hands back a download
  card with the finished video. Prefer it - it is the same engine below,
  already wired for this app.
- **This skill's engine** `scripts/ve.py` through `run_shell`/`run_command`
  (a desktop session, or a coding agent with a shell):
  `python3 <this skill's folder>/scripts/ve.py ...`
- **`read_skill_file`** for `references/styles.md` (how each kind of video
  is built) and `references/ffmpeg.md` (tested commands and their traps).

If you have neither a shell nor the tool, say so plainly and offer to write
the edit plan and caption text instead.

A request that names places in ordinary words instead of a folder ("footage
in my Videos folder, storyboard in the Space Jason and I share") is the
one-shot-video skill's job: read it, resolve the places with its locator,
then edit here with `--storyboard`.

## The workflow

1. **Get the brief straight.** What is the video for, how long, and where
   does it live? Ask at most two questions if something is truly missing;
   otherwise choose sensible defaults (16:9, about a minute, captions on).
2. **Probe before anything.** Know what you have: resolutions, frame
   rates, durations, which clips have sound.
3. **Look and listen.** Sample frames from every clip and read the audio
   transcript if the brief depends on words. Never cut blind.
4. **Say the treatment in three lines** - the shape, the tone, the
   ending - and then build. On a long render, tell the user it is running
   before you start it.
5. **Edit.** Write the plan: a shot list with in/out points, titles,
   captions, music, and where each line of dialogue lands.
6. **Render** to `out/<project>/`, never over the source folder.
7. **QA the result, not the plan.** Probe the output, check loudness,
   extract frames and actually look at them. Fix what is wrong and render
   again - at least once for anything that matters.
8. **Deliver** the file path (or the download card), a one-line summary
   and what you changed from the brief.

## Rules that keep an edit good

- **Hook in the first two seconds.** Face, motion, or a line worth hearing -
  never a slow fade from black.
- **Cut on motion or the beat, not mid-word.** Dialogue cuts land a few
  frames after the word ends; music cuts land on the beat.
- **Never a shot under ~6 frames** and never more than ~5 s without a reason.
- **Vary shot length**: long, short, short, long reads as intent; a metronome
  reads as a slideshow.
- **One idea per beat.** The picture and the words say the same thing.
- **Audio leads picture** by 2-4 frames when dialogue enters a new shot.
- **Music under speech.** Duck the track whenever someone talks.
- **End card holds at least 3 s** with the name and one line of what it is.
- **Loudness is measured, not guessed**: -14 LUFS integrated, true peak
  under -1 dB.

## Commands

Everything writes under `<folder>/out/` unless `--out` says otherwise.

```sh
# what the files are
python3 .../scripts/ve.py probe "<folder>"/*.MOV

# shots, energy, beats, contact sheets, optional transcript
python3 .../scripts/ve.py analyze "<folder>" --transcribe

# one command: plan from the brief and render (writes plan.json + mp4 + qa)
python3 .../scripts/ve.py auto "<folder>" --brief "60s trailer for Imperial Daily, all characters, end on imperialdaily.com" --style trailer --duration 60

# follow a storyboard (md/txt/json): shot order, lengths, title cards, exact clips
python3 .../scripts/ve.py auto "<folder>" --brief "Skydive" --storyboard "<storyboard.md>"
python3 .../scripts/ve.py storyboard "<storyboard.md>"   # what the engine reads

# or write your own edit decision list as plan.json (see references) and render it
python3 .../scripts/ve.py render "<folder>/out/<project>/plan.json"

# check a finished file
python3 .../scripts/ve.py qa "<video.mp4>"
```

`auto` accepts `--aspect 9:16|1:1|4:5|16:9`, `--title`, `--music <file>`,
`--seed` (same seed, same edit), `--plan-only` (write plan.json, no render)
and `--fast` (quicker, rougher render for drafts).

## When something is missing

- **No ffmpeg**: say it needs `ffmpeg` (brew install ffmpeg) and offer to
  write the plan meanwhile.
- **No whisper**: skip the transcript; cut from what you can see and hear
  in sampled frames, and say captions need it.
- **No numpy**: the engine still renders; the music is left silent.

## Reference

- `references/styles.md` - trailer, reel/short, music video, recap,
  talking head, explainer; the craft behind each.
- `references/ffmpeg.md` - tested commands, and the traps that cost
  renders.
