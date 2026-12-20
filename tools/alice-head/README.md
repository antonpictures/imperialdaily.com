# A character's 3D GNM head

How the fitted 3D heads in the orbs are produced, and how to rebuild them.
One pack per character: `alice` (`apps/web/public/alice-head/`) and `radius`
(`apps/web/public/radius-head/`); `AliceHead.tsx` takes a `slug` and loads
`public/<slug>-head/<slug>-*`.

## What ships in the web app

`apps/web/public/<slug>-head/` is the runtime pack `AliceHead.tsx` fetches:

| File | What |
|---|---|
| `<slug>-head.json` | counts + morph target names (`hasOpenUV` when the speech frame is baked in) |
| `<slug>-head.bin` | float32 positions, uint32 indices, float32 morph deltas, colors, photo UVs, open-photo UVs |
| `<slug>-photo.jpg` | closed-mouth portrait used as the mesh texture |
| `<slug>-photo-open.jpg` | open-mouth portrait, blended in while the mouth opens |
| `<slug>-head-track.json` | optional 75-frame @ 25 fps track: 7 morph channels + head turn (Alice only; Radius uses the live sway) |

`apps/web/src/app/alice-head/page.tsx` is a preview route showing the head in
four call states. `apps/web/public/portraits/alice-photo.jpg` is the character
card portrait (fallback when WebGL or the pack fails).

## Speech frame

The closed portrait is fitted once (`closed-fit.npz`) and the open-mouth
portrait is fitted the same way (`open-fit.npz`). `build_speech_frame.py`
takes the expression difference between the two fits on the same identity and
pose and writes it as the `mouthOpen` morph — the real jaw/lips/teeth of the
open photo instead of an isolated PCA component. It also appends the open
photo's UVs (the closed camera's projection of the morphed vertices, since the
two photos share framing).

In the renderer the `mouthOpen` morph is left un-normalized (influence 1 = the
fitted open pose) and the material cross-fades its texture to
`alice-photo-open.jpg` as the mouth opens, so talking shows her real open lips
and teeth rather than stretched closed-mouth skin.

## Rebuilding

Needs the Google GNM prediction repo and its `.venv` (Python 3.12, JAX, llvm@21).
Point `GNM_DIR` at the GNM checkout (defaults to `~/Desktop/alice/gnm`).
Source images live in `ai faces/1 Alice of SIFTA Free/`.

```sh
# SLUG is alice or radius; sources live in "ai faces/...".
# 1. Head mesh + morph deltas from the closed-mouth portrait
.venv/bin/python tools/alice-head/export_mesh.py "ALCE PHOTO.png" apps/web/public/$SLUG-head $SLUG-head

# 2. Fits for the speech frame (closed + open-mouth portrait)
.venv/bin/python tools/alice-head/fit_params.py "ALCE PHOTO.png" tools/alice-head/closed-fit.npz
.venv/bin/python tools/alice-head/fit_params.py "ALCE PHOTO mouth open copy.png" tools/alice-head/open-fit.npz

# 3. Bake the mouthOpen morph + open-photo UVs + texture into the pack
.venv/bin/python tools/alice-head/build_speech_frame.py \
  tools/alice-head/closed-fit.npz tools/alice-head/open-fit.npz \
  "ALCE PHOTO mouth open copy.png" apps/web/public/$SLUG-head $SLUG-head

# 4. Per-frame track from a video clip (Alice: the GIF converted to mp4 first)
ffmpeg -i "Alice Video.gif" -vf fps=25 -pix_fmt yuv420p alice-source.mp4
.venv/bin/python tools/alice-head/export_video_track.py alice-source.mp4 alice-head-track.json 25
```

Radius's current pack is rebuilt the same way from five stills of an
iPhone capture session (see `ai faces/4 Radius/cap-2026-12-20/`): a relaxed
closed mouth as the base, "ah" open, a closed-lip smile, raised brows and
closed eyes:

```sh
# fits saved under tools/alice-head/radius/
.venv/bin/python tools/alice-head/build_head.py \
  --base tools/alice-head/radius/base-fit.npz \
  --base-photo "ai faces/4 Radius/cap-2026-12-20/neutral.png" \
  --morph mouthOpen:tools/alice-head/radius/open-fit.npz:lower \
  --open-photo "ai faces/4 Radius/cap-2026-12-20/open.png" \
  --morph smile:tools/alice-head/radius/smile-fit.npz:lower:0.6 \
  --morph browsUp:tools/alice-head/radius/browsup-fit.npz:upper \
  --morph blink:tools/alice-head/radius/eyesclosed-fit.npz:upper \
  --colored-backdrop \
  --out apps/web/public/radius-head --prefix radius-head
```

`--colored-backdrop` keys out a plain warm wall (the home selfie has no
studio white); skin is far more saturated, so the wall alone is filled from
the nearest skin/hair/shirt colour. The HEIC originals were rotated and
scaled to 1200x1600 PNG with ffmpeg (`sips` renders these dark). His
`mouthOpen` is the real 23 mm open pose from the neutral camera, masked below
the eye line, so the jaw, lips and teeth move without lifting the cheeks.
Before this rebuild his pack paired a 512 crop with full-frame UVs from
`Radius --2.png` / `Radius --3.png` (the old laughing GIF frames), with no
`rawMorphs` and a 6 mm mouthOpen. Jeff's Inception
(`provider-inception` in `OpenLiveOrb.tsx`, slug `inception`) likewise from
`inception-1.png` and `inception-2.png`. Codex Altman Free (`codex`, slug
`codex`) from `codex-1.jpeg` (closed) and `codex-3.jpeg` (open smile). The
Octocat (`copilot`, slug `octocat`) from `octocat-2.png` and `octocat-3.png`;
SpaceX Free (`cursor`, slug `spacex`) from `elon-1.png` and `elon-3.png`.
Carlton Free (`kiro`, slug `carlton`) from `carlton-1.jpeg` and
`carlton-4.jpeg`; Maria / Jensen's Girlfriend (`maria`) from `maria-1.png` and
`maria-3.png`; Solar SIFTA Free (`hermes`) from `hermes-1.png` and
`hermes-3.png`.

Solar's current pack was rebuilt from a front-on photo set instead, with
`build_head.py` (one identity and camera from a neutral photo; each other
photo contributes only its expression as a named morph, masked to the
region it should move):

```sh
# fits: neutral (base), mouth wide open, smile, wide-eyed surprise
for p in "Solar - (5).jpeg:base" "Solar -.jpeg:open" "Solar - (2).jpeg:smile" "Solar - (4).jpeg:surprise"; do
  .venv/bin/python tools/alice-head/fit_params.py "/Users/ioanganton/Desktop/solar/${p%%:*}" tools/alice-head/solar/${p##*:}-fit.npz
done
.venv/bin/python tools/alice-head/build_head.py \
  --base tools/alice-head/solar/base-fit.npz --base-photo "/Users/ioanganton/Desktop/solar/Solar - (5).jpeg" \
  --morph mouthOpen:tools/alice-head/solar/open-fit.npz:lower --open-photo "/Users/ioanganton/Desktop/solar/Solar -.jpeg" \
  --morph smile:tools/alice-head/solar/smile-fit.npz:lower:0.6 \
  --morph browsUp:tools/alice-head/solar/surprise-fit.npz:upper \
  --out apps/web/public/hermes-head --prefix hermes-head
# look at it without a browser: neutral / open / smile / surprise
.venv/bin/python tools/alice-head/preview_pack.py apps/web/public/hermes-head hermes-head /tmp/solar.png --morph smile=1
```

`headpack.py` is the shared texture framing: the mesh UVs and every texture
(closed, open) come from one square crop, so the photo's detail lands on the
features it came from and does not jump when the mouth opens. A morph whose
delta is real photo geometry is listed in the pack's `rawMorphs` and is not
rescaled by the viewer.

`fit_params.py` resolves the fitted parameters itself instead of importing the
solver's Mitsuba mesh visualiser, so fitting never loads Dr.Jit (whose Metal
init aborts on some Apple GPUs with "could not create pipeline state
compress_scatter"). The fits are slow — roughly ten minutes per still on CPU;
the five Radius fits can run in parallel.

The `*-fit.npz` files and `alice-head-fit-raw.npz` are the raw fits: tweaks to
the morphs, UVs or track can be recomputed from them without re-running the
minutes-long fits.

## How the renderer uses it

- `AliceHead.tsx` drives morph influences from the track, live voice level and
  mood, with blinking procedural where the fit is flat.
- Head rotation is weighted per vertex (0 below the mid-neck, 1 above the jaw)
  in a shader so the shoulders stay fixed while the head turns, gated by
  `TRACK_WEIGHT` and clamped around forward gaze.
