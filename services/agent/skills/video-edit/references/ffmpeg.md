# ffmpeg: tested commands and the traps

Written for the edits this skill makes. `ve.py` already encodes these;
read this when you are writing a command by hand.

## Probe first

```sh
ffprobe -v error -show_format -show_streams -of json in.MOV
ffprobe -v error -select_streams v:0 -show_entries stream=width,height,r_frame_rate,duration -of csv=p=0 in.MOV
```

HEVC phone clips (`hvc1`, 1920x1080, 29.97 or 30, data streams beside
video/audio) are normal: `hevc` decodes fine, ignore the `data` streams.

## Trim: `-t`, not `-to`

With `-ss` before `-i`, `-to` is ambiguous about its origin. Use a
duration:

```sh
ffmpeg -ss 12.0 -t 2.5 -i in.MOV -c:v libx264 -preset medium -crf 17 -an out.mp4
```

`-ss` before `-i` seeks fast and is still frame-accurate (ffmpeg decodes
from the keyframe and discards); after `-i` it is slow and also accurate.

## One frame rate everywhere

A timeline with mixed 29.97/30 sources drifts. Force the rate:

```sh
-vf "fps=30,setsar=1,format=yuv420p"
```

## Fit any source to a frame (cover + punch-in)

```sh
-vf "scale=1920:1080:force_original_aspect_ratio=increase,crop=1920:1080,"
```

Punch-in 1.15x around a point (fx, fy from 0 to 1):

```sh
scale=2208:1242:force_original_aspect_ratio=increase,crop=1920:1080:(iw-1920)*0.5:(ih-1080)*0.4
```

## Concatenate

Encode every piece with the SAME size, fps, codec settings and
`-video_track_timescale`, then:

```sh
ffmpeg -f concat -safe 0 -i list.txt -c copy body.mp4
```

Mismatched pieces glitch at the joins. Re-encode the final anyway (filters
force it), which also heals small mismatches.

## Title overlays

PNG with alpha, looped, faded in and out, shown in a window:

```sh
ffmpeg -i body.mp4 -loop 1 -i title.png -filter_complex \
 "[1:v]format=rgba,fade=in:st=10:d=0.3:alpha=1,fade=out:st=12.7:d=0.3:alpha=1[o]; \
  [0:v][o]overlay=enable='between(t,10,13)'[v]" -map "[v]" out.mp4
```

Draw text directly only with a real font file:

```sh
-vf "drawtext=fontfile=/System/Library/Fonts/Supplemental/Arial Black.ttf:text='HELLO':fontsize=80:fontcolor=white:box=1:boxcolor=black@0.6:x=40:y=40"
```

Pillow (PIL) is usually better for layout: render at 2x, downsample, and
use ffmpeg only to place the finished image.

## Loudness: measure, then correct

```sh
# pass 1: measure
ffmpeg -i mix.wav -af loudnorm=I=-14:TP=-1:LRA=11:print_format=json -f null -
# pass 2: correct with the measured values
ffmpeg -i mix.wav -af "loudnorm=I=-14:TP=-1:LRA=11:measured_I=-19.3:measured_TP=-2.1:measured_LRA=6.2:measured_thresh=-30.1:offset=0.4" out.wav
```

AAC can overshoot true peak after normalization; add
`alimiter=limit=0.89:level=false` on the audio you mux.

## Duck music under speech

```sh
ffmpeg -i music.wav -i speech.wav -filter_complex \
 "[0:a][1:a]sidechaincompress=threshold=0.03:ratio=8:attack=20:release=400[duck]; \
  [duck][1:a]amix=inputs=2:duration=first:dropout_transition=2[a]" -map "[a]" out.wav
```

When you generate the music yourself, bake the duck into the samples - it
is simpler and exact (what `ve.py` does).

## Captions

```sh
whisper in.MOV --model base --language en --output_format srt --output_dir subs/
```

Burn them with a styled subtitle filter or render them as overlays when
you need per-word styling:

```sh
-vf "subtitles=captions.ass:force_style='FontName=Arial Black,FontSize=22,Outline=3,MarginV=60'"
```

## Vertical reframe

```sh
-vf "crop=ih*9/16:ih,scale=1080:1920"          # crop, loses the sides
-vf "scale=1080:-2,pad=1080:1920:0:(oh-ih)/2:black"  # pad, keeps everything
```

Follow the subject by choosing the crop x per shot, not per frame.

## Delivery

```sh
-c:v libx264 -preset medium -crf 18 -pix_fmt yuv420p -c:a aac -b:a 192k \
 -movflags +faststart out.mp4
```

`+faststart` matters for the website player (the header is read before
the body). Serve MP4s with byte-range support so the player can seek.

## QA

```sh
ffprobe -v error -show_entries format=duration -of csv=p=0 out.mp4
ffmpeg -i out.mp4 -vf "blackdetect=d=0.3:pix_th=0.08" -f null -   # find holes
ffmpeg -i out.mp4 -af loudnorm=print_format=json -f null -          # loudness
ffmpeg -ss 12 -i out.mp4 -frames:v 1 frame.jpg                      # look at it
```

Sampling 6 frames across the file and looking at them catches more than
every automatic check combined.
