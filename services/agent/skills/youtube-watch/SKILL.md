---
name: youtube-watch
description: Pause YouTube or any video in Chrome/Safari before speaking, then resume after. Use when watching video together or asked to pause, play or check the video.
---

# Watching video together (pause to talk)

When watching a video with the user, pause it before you speak and resume it after.
The video stays in the user's browser (Chrome or Safari); control it with the local script.

In a live call, Imperial Daily already pauses the playing video before the companion speaks
and resumes it after, so you usually do not need to call anything. Use the commands below
when the user explicitly asks you to pause, play or check the video, or to verify state.

## Command

From this skill's folder (relative paths are relative to the directory holding this SKILL.md):

```sh
node scripts/youtube-watch.mjs status          # what's playing
node scripts/youtube-watch.mjs pause           # pause the playing media
node scripts/youtube-watch.mjs play            # resume
node scripts/youtube-watch.mjs toggle          # pause <-> play
node scripts/youtube-watch.mjs pause chrome    # force Chrome or Safari
```

The script returns one JSON line: `ok`, `browser`, `paused`/`playing`, `currentTime`, `url`, `reason`.

## How to use it

1. **Before you speak over the video:** run `pause`. Confirm `ok: true` and `paused: true` (or `no_video_tab` means nothing was playing - that's fine, just speak).
2. **Say what you need to say.**
3. **When you're done:** run `play` to resume exactly the media that was paused.
   It never resumes a video the user paused themselves.

Do this every time you interrupt the video to talk. Do not resume if the user asked you to keep it paused.

## Setup (one-time)

- **Chrome:** View > Developer > **Allow JavaScript from Apple Events** (must be on, or pause/play fails).
- **Safari:** Develop > **Allow JavaScript from Apple Events**.
- macOS only (AppleScript). Works on the frontmost/playing tab with a `<video>`/`<audio>` element (YouTube, most players).

## Notes

- Read-only `status` never changes playback.
- If the result shows `ok: false` with `reason: "permission"`, tell the user to enable "Allow JavaScript from Apple Events" for that browser.
- Works in both Chrome and Safari; `pause` scans both and records what it paused so `play` resumes the same video.
