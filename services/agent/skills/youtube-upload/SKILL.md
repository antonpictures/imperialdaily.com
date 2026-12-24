---
name: youtube-upload
description: Use when the user asks to upload a video or clip to YouTube, says "upload from here", or wants the title, description or thumbnail filled in, including uploading a whole folder of prepared clips.
---

# Uploading clips to YouTube

You drive YouTube in the user's browser with the computer-use tools, one
upload at a time. The clip folders are already prepared: each one holds
everything YouTube asks for.

## The inbox: "upload from here"

The default folder is:

`/Users/ioanganton/Desktop/upload from here`

- "upload from here", "upload the clips", "upload the next ones", or no
  file named at all: use that folder. A path or folder the user names in the
  same request replaces it.
- The queue is what is in the folder NOW: its subfolders sorted by name.
  Never trust a number from an earlier conversation ("clip 2", "files 3 to
  6"): the folder and the markers below are the only authority, because the
  clips are renamed, replaced and removed all the time.
- Ignore hidden entries and `.DS_Store`. A subfolder is a clip folder when
  it holds one video file, `*.mp4` or `*.mov`.
- If the folder holds category subfolders (no video directly inside them)
  and those contain clip folders, work through the categories in name order.
- If the folder is empty or has no clip folders, say so and do nothing.

## One clip folder

- the video file, named with its title,
- `title.txt`, the exact title,
- `description.txt`, the exact description, footer included,
- `thumbnail.jpg`, 1280 by 720,
- `metadata.json`, the same fields plus tags and timing,
- `uploaded.json`, only after a verified upload (see below).

`title.txt` and `description.txt` are the authority. Read them with
`read_file` before touching the browser. Never invent or rewrite them. If a
folder lacks them, use `metadata.json`; if that is missing too, skip the
folder and say why.

## Before uploading: what is already up

This check comes FIRST, before the Create button, never after the upload
starts.

1. A clip folder with `uploaded.json` is already up: skip it silently and
   move to the next.
2. In YouTube Studio, Content, search the exact title (the first sentence of
   `title.txt` is enough). If a video with that title already exists, even
   one the user uploaded by hand, do not upload it again: write its
   `uploaded.json` from the Studio row and move on.
3. If YouTube warns mid-upload that the video already exists, cancel that
   upload and treat the clip as done.

Write the marker with `write_file` as:

`{"title": "...", "visibility": "unlisted", "url": "https://youtu.be/...", "at": "2026-12-20T23:00:00Z"}`

Leave out `url` when YouTube did not show one. If no file tool is available,
say the marker could not be written and skip the folder next time by hand.

## The browser is Google Chrome

Always work in **Google Chrome**, even when Safari is the system default.
Never use `open_url` for this task: it opens the default browser, which here
is Safari.

1. `open_app` with "Google Chrome", or `get_app_state` on it when it runs.
2. `get_app_state` on Google Chrome and confirm from the tree that it is
   Chrome before any click.
3. Focus its address bar with `keypress` `["cmd", "l"]`, `type` the address,
   `keypress` `["enter"]`.

## One upload

1. Go to `https://www.youtube.com/upload`. Read the page.
2. Confirm the signed-in channel is the one the user means when the page
   names it. Wrong channel, or signed out: stop and ask.
3. Click **Create** (the plus), then **Upload video**. A direct **Select
   files** button on the page does the same.
4. Click **Select files**. In the file dialog:
   - `keypress` `["cmd", "shift", "g"]` (a "Go to folder" field appears),
   - `type` the absolute path of the video file, full path with the name,
   - `keypress` `["enter"]`, then `["enter"]` again, or click **Open**.
   The dialog can be its own window: if the main window's tree does not show
   it, `list_windows`, then `get_app_state` on the dialog.
5. `wait`, then look again until the details form appears and the upload is
   under way.
6. Fill **Title** from `title.txt`. YouTube pre-fills it from the file name,
   so check it matches instead of assuming.
7. Fill **Description** from `description.txt`. Click the field first; use
   `set_value` when it works, else `cmd a` then paste with `type`.
8. Click **Upload thumbnail** and choose `thumbnail.jpg` the same way as the
   video. Confirm the preview changed.
9. Audience: **No, it's not made for kids**, unless the user says otherwise.
10. **Next**. Skip Video elements unless asked. On **Checks**, read every
    warning. A copyright claim or a block: stop and tell the user.
11. Visibility: **Unlisted** by default. Private or Public only when the user
    said so. Never Public unless they asked in this request.
12. The final button (**Publish** or **Save**) is the irreversible step.
    Click it only when the request already said to publish. Otherwise save as
    Unlisted and say what you saved.
13. Verify: read the confirmation, open YouTube Studio, Content, find the
    video, and check the title, visibility and thumbnail. Then write
    `uploaded.json`.

## Rules that never bend

- Stop and ask on a login, 2FA, captcha, "verify it's you", an unknown
  channel, or a channel switch.
- Never open, read or fill from a password manager.
- Never change channel settings, delete videos, or edit other videos.
- One upload at a time; finish or abandon one before starting the next.
- Never say a video is uploaded, published or has a thumbnail unless the
  Studio page shows it.
- A click that fails twice with an unknown or stale element is not tried a
  third time: `get_app_state` again, then find the element by its label.
- Keep it quiet: at most one short line before starting and a short result
  when a upload is done.

## Reporting

Per finished clip: the title, the visibility and the link, one line. At the
end: what went up, what was skipped as already uploaded, and what failed.
