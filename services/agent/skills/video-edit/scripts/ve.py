#!/usr/bin/env python3
"""ve.py - Imperial Daily's local video-edit engine.

One engine, no cloud: ffmpeg and ffprobe do the heavy lifting, Pillow draws the
titles, numpy synthesizes the score. The same file is the skill's script (a
character with a shell runs it) and what the edit_video tool spawns.

Commands
  probe   PATH...                what each file is, as JSON
  analyze FOLDER [--out DIR]     shots, energy, beats, contact sheets, transcript
  render  PLAN.json [--out DIR]  render a written edit decision list
  auto    FOLDER [--brief "..."] [--storyboard FILE]  plan an edit and render it
  storyboard FILE               a storyboard as the structure auto reads
  qa      VIDEO                  duration, loudness, sampled frames, verdict

Only the footage is read; everything is written under <folder>/out/ (or --out).
"""

from __future__ import annotations

import argparse
import glob
import json
import math
import os
import random
import re
import shutil
import subprocess
import sys
import tempfile
import wave

# --------------------------------------------------------------------------
# basics

VIDEO_EXT = {".mov", ".mp4", ".m4v", ".mkv", ".webm", ".avi", ".mts", ".m2ts"}
AUDIO_EXT = {".mp3", ".wav", ".m4a", ".aac", ".flac", ".ogg", ".opus"}
FONT_DIRS = ["/System/Library/Fonts/Supplemental", "/System/Library/Fonts", "/Library/Fonts",
             os.path.expanduser("~/Library/Fonts")]

def log(msg: str) -> None:
    print(msg, file=sys.stderr, flush=True)

def die(msg: str, code: int = 1) -> None:
    print(msg, file=sys.stderr, flush=True)
    sys.exit(code)

def which(bin_name: str) -> str | None:
    return shutil.which(bin_name)

def run(cmd: list[str], quiet: bool = True) -> subprocess.CompletedProcess:
    p = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    if p.returncode != 0 and not quiet:
        log("$ " + " ".join(cmd))
        log(p.stderr[-4000:])
    return p

def run_checked(cmd: list[str]) -> subprocess.CompletedProcess:
    p = run(cmd)
    if p.returncode != 0:
        log("$ " + " ".join(cmd))
        log(p.stderr[-4000:])
        die(f"ffmpeg failed (exit {p.returncode})")
    return p

def fmt_num(x: float) -> str:
    return f"{x:.3f}".rstrip("0").rstrip(".")

# --------------------------------------------------------------------------
# probe

def ffprobe_json(path: str) -> dict:
    p = run(["ffprobe", "-v", "error", "-show_format", "-show_streams", "-of", "json", path])
    if p.returncode != 0:
        return {}
    try:
        return json.loads(p.stdout or "{}")
    except json.JSONDecodeError:
        return {}

def probe_one(path: str) -> dict:
    d = ffprobe_json(path)
    streams = d.get("streams") or []
    v = next((s for s in streams if s.get("codec_type") == "video"), None)
    a = next((s for s in streams if s.get("codec_type") == "audio"), None)
    fmt = d.get("format") or {}
    fps = 0.0
    if v:
        num, _, den = (v.get("r_frame_rate") or "0/1").partition("/")
        try:
            fps = float(num) / float(den or 1) if float(den or 1) else 0.0
        except ValueError:
            fps = 0.0
    return {
        "path": os.path.abspath(path),
        "name": os.path.basename(path),
        "duration": round(float(fmt.get("duration") or (v or {}).get("duration") or 0), 3),
        "bytes": int(fmt.get("size") or 0),
        "width": int(v.get("width") or 0) if v else 0,
        "height": int(v.get("height") or 0) if v else 0,
        "fps": round(fps, 3),
        "vcodec": (v or {}).get("codec_name"),
        "acodec": (a or {}).get("codec_name"),
        "channels": int(a.get("channels") or 0) if a else 0,
        "hasVideo": bool(v),
        "hasAudio": bool(a),
    }

def media_files(folder: str, kinds: str = "video") -> list[str]:
    out = []
    for name in sorted(os.listdir(folder)):
        p = os.path.join(folder, name)
        if not os.path.isfile(p) or name.startswith("."):
            continue
        ext = os.path.splitext(name)[1].lower()
        if ext in VIDEO_EXT and "v" in kinds:
            out.append(p)
        elif ext in AUDIO_EXT and "a" in kinds:
            out.append(p)
    return out

# --------------------------------------------------------------------------
# filters

ASPECTS = {
    "16:9": (1920, 1080), "9:16": (1080, 1920), "1:1": (1080, 1080),
    "4:5": (1080, 1350), "4:3": (1440, 1080), "21:9": (2560, 1080),
}

def aspect_size(aspect: str, width: int | None = None) -> tuple[int, int]:
    w, h = ASPECTS.get(aspect, ASPECTS["16:9"])
    if width and width != w:
        h = int(round(width * h / w / 2) * 2)
        w = width
    return w, h

GRADES = {
    "none": "",
    "warm": "eq=saturation=1.1:contrast=1.06:brightness=0.01,colorbalance=rm=0.05:gm=0.01:bm=-0.04",
    "cool": "eq=saturation=1.06:contrast=1.06,colorbalance=rm=-0.03:gm=0.0:bm=0.06",
    "vivid": "eq=saturation=1.18:contrast=1.1",
    "mono": "hue=s=0.1,eq=contrast=1.08",
    "dim": "eq=brightness=-0.16:saturation=0.9,boxblur=2:1",
    "dark": "eq=brightness=-0.28:saturation=0.7,boxblur=3:1",
}

def fit_chain(w: int, h: int, zoom: float = 1.0, focus=(0.5, 0.5), fps: float = 30) -> str:
    """Scale-and-crop a source to w x h, with an optional punch-in around a point."""
    fx, fy = focus
    z = max(1.0, zoom)
    sw, sh = int(round(w * z)), int(round(h * z))
    return (
        f"scale={sw}:{sh}:force_original_aspect_ratio=increase,"
        f"crop={w}:{h}:(iw-{w})*{fmt_num(fx)}:(ih-{h})*{fmt_num(fy)},"
        f"fps={fmt_num(fps)},setsar=1,format=yuv420p"
    )

# --------------------------------------------------------------------------
# titles (Pillow)

def load_font(size: int, weight: str = "black") -> object:
    from PIL import ImageFont
    prefs = {
        "black": ["Arial Black.ttf", "Impact.ttf", "DIN Condensed Bold.ttf", "Avenir Next.ttc", "Futura.ttc"],
        "bold": ["DIN Condensed Bold.ttf", "Arial Bold.ttf", "Avenir Next.ttc", "Futura.ttc"],
        "thin": ["Avenir Next.ttc", "Futura.ttc", "DIN Condensed Bold.ttf"],
    }[weight if weight in ("black", "bold", "thin") else "black"]
    for d in FONT_DIRS:
        for name in prefs:
            p = os.path.join(d, name)
            if os.path.exists(p):
                try:
                    return ImageFont.truetype(p, size)
                except OSError:
                    continue
    return ImageFont.load_default()

def wrap_text(draw, text: str, font, max_w: int) -> list[str]:
    words = text.split()
    lines, cur = [], ""
    for word in words:
        trial = (cur + " " + word).strip()
        if draw.textlength(trial, font=font) <= max_w or not cur:
            cur = trial
        else:
            lines.append(cur)
            cur = word
    if cur:
        lines.append(cur)
    return lines

def text_size(draw, lines: list[str], font, leading: float = 1.06) -> tuple[int, int]:
    w = max((draw.textlength(l, font=font) for l in lines), default=0)
    hh = (font.size * leading) if hasattr(font, "size") else 40
    return int(w), int(hh * max(1, len(lines)))

def draw_centered(draw, lines, font, w, y, fill, leading=1.06, shadow=None):
    lh = (font.size * leading) if hasattr(font, "size") else 40
    for i, line in enumerate(lines):
        tw = draw.textlength(line, font=font)
        x = (w - tw) / 2
        yy = y + i * lh
        if shadow:
            draw.text((x + shadow[0], yy + shadow[1]), line, font=font, fill=shadow[2])
        draw.text((x, yy), line, font=font, fill=fill)

def glow_layer(w: int, h: int, lines, font, y: int, color=(255, 255, 255, 255), blur: int = 18):
    from PIL import Image, ImageDraw, ImageFilter
    lay = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    d = ImageDraw.Draw(lay)
    draw_centered(d, lines, font, w, y, color)
    return lay.filter(ImageFilter.GaussianBlur(blur))

def card_image(kind: str, lines: list[str], sub: str | None, w: int, h: int):
    """One full-frame title card, drawn at 2x and downsampled."""
    from PIL import Image, ImageDraw, ImageFilter
    S = 2
    W, H = w * S, h * S
    img = Image.new("RGB", (W, H), (5, 5, 7))
    d = ImageDraw.Draw(img)
    # a soft vertical gradient so the black is not flat
    for i in range(H):
        v = int(6 + 10 * (i / H))
        d.line([(0, i), (W, i)], fill=(v, v, v + 2))
    if kind == "hook":
        font = load_font(int(H * 0.085), "black")
        wrapped = []
        for ln in lines:
            wrapped += wrap_text(d, ln, font, int(W * 0.84))
        tw, th = text_size(d, wrapped, font)
        y = (H - th) // 2
        glow = glow_layer(W, H, wrapped, font, y, (120, 200, 255, 200), blur=30 * S)
        img = Image.alpha_composite(img.convert("RGBA"), glow).convert("RGB")
        d = ImageDraw.Draw(img)
        draw_centered(d, wrapped, font, W, y, (255, 255, 255, 255), shadow=(4 * S, 4 * S, (0, 0, 0, 220)))
    elif kind == "cast":
        font = load_font(int(H * 0.068), "black")
        sfont = load_font(int(H * 0.026), "bold")
        y0 = int(H * 0.16)
        for i, name in enumerate(lines):
            y = y0 + i * int(H * 0.079)
            d.text((int(W * 0.1), y), f"{i + 1:02d}", font=sfont, fill=(120, 200, 255, 255))
            d.text((int(W * 0.16), y - int(H * 0.006)), name.upper(), font=font, fill=(255, 255, 255, 255))
        if sub:
            d.text((int(W * 0.1), H - int(H * 0.09)), sub.upper(), font=sfont, fill=(170, 170, 180, 255))
    elif kind == "end":
        font = load_font(int(H * 0.115), "black")
        sfont = load_font(int(H * 0.034), "bold")
        tfont = load_font(int(H * 0.03), "thin")
        title = lines[0] if lines else "IMPERIAL DAILY"
        tw = d.textlength(title, font=font)
        y = int(H * 0.34)
        glow = glow_layer(W, H, [title], font, y, (120, 200, 255, 220), blur=26 * S)
        img = Image.alpha_composite(img.convert("RGBA"), glow).convert("RGB")
        d = ImageDraw.Draw(img)
        d.text(((W - tw) / 2, y), title, font=font, fill=(255, 255, 255, 255))
        if sub:
            sw = d.textlength(sub, font=sfont)
            d.text(((W - sw) / 2, y + int(H * 0.16)), sub, font=sfont, fill=(220, 220, 228, 255))
        if len(lines) > 1:
            url = lines[1]
            uw = d.textlength(url, font=tfont)
            pad = int(H * 0.02)
            bx, by = (W - uw) / 2 - pad * 2, y + int(H * 0.26)
            d.rounded_rectangle([bx, by, bx + uw + pad * 4, by + tfont.size + pad * 2],
                                radius=int(H * 0.03), outline=(120, 200, 255, 255), width=2 * S)
            d.text(((W - uw) / 2, by + pad), url, font=tfont, fill=(255, 255, 255, 255))
    else:  # plain
        font = load_font(int(H * 0.07), "bold")
        wrapped = []
        for ln in lines:
            wrapped += wrap_text(d, ln, font, int(W * 0.8))
        tw, th = text_size(d, wrapped, font)
        draw_centered(d, wrapped, font, W, (H - th) // 2, (255, 255, 255, 255))
        if sub:
            sfont = load_font(int(H * 0.03), "bold")
            sw = d.textlength(sub, font=sfont)
            d.text(((W - sw) / 2, (H + th) // 2 + int(H * 0.04)), sub, font=sfont, fill=(180, 180, 190, 255))
    return img.resize((w, h), Image.LANCZOS)

def lower_third_image(name: str, role: str, w: int, h: int):
    """A transparent lower-third: name + role, bottom left."""
    from PIL import Image, ImageDraw
    S = 2
    W, H = w * S, h * S
    img = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    nfont = load_font(int(H * 0.055), "black")
    rfont = load_font(int(H * 0.024), "bold")
    x, y = int(W * 0.07), int(H * 0.74)
    name = name.upper()
    nw = d.textlength(name, font=nfont)
    bar_h = int(H * 0.10)
    d.rectangle([x - int(W * 0.015), y - int(H * 0.012), x + nw + int(W * 0.02), y + bar_h], fill=(8, 8, 12, 180))
    d.rectangle([x - int(W * 0.015), y - int(H * 0.012), x - int(W * 0.012), y + bar_h], fill=(120, 200, 255, 255))
    d.text((x, y), name, font=nfont, fill=(255, 255, 255, 255))
    d.text((x, y + int(H * 0.062)), role.upper(), font=rfont, fill=(120, 200, 255, 255))
    return img.resize((w, h), Image.LANCZOS)

def write_frames_png(img, count: int, folder: str, prefix: str) -> list[str]:
    paths = []
    for i in range(count):
        p = os.path.join(folder, f"{prefix}_{i:05d}.png")
        img.save(p)
        paths.append(p)
    return paths

# --------------------------------------------------------------------------
# music (numpy, local, no samples)

SR = 48000

def _np():
    try:
        import numpy as np
        return np
    except Exception:
        return None

def synth_score(duration: float, bpm: float = 96.0, mood: str = "trailer", sr: int = SR, hit_at: float | None = None):
    """A trailer-ish score: sub drone, pulse, hats, minor ostinato, braams,
    a riser into the hit and a final hit. Returns a stereo (n, 2) float array
    or None when numpy is missing."""
    np = _np()
    if np is None:
        return None
    n = int(duration * sr) + sr // 2
    t = np.arange(n) / sr
    out = np.zeros(n, dtype=np.float64)
    rng = np.random.default_rng(7)
    beat = 60.0 / bpm
    bar = beat * 4
    hit = float(hit_at) if hit_at is not None else duration - beat * 1.05

    def env_ad(start: float, attack: float, decay: float, curve: float = 2.0):
        x = np.clip((t - start) / attack, 0, 1)
        y = np.exp(-np.clip((t - start - attack), 0, None) / max(decay, 1e-3))
        return (x ** 1.5) * y

    def kick(at: float, gain: float = 0.9):
        nonlocal out
        dur = 0.45
        m = (t >= at) & (t < at + dur)
        tt = t[m] - at
        f = 130 * np.exp(-tt * 26) + 42
        ph = 2 * np.pi * np.cumsum(f) / sr
        out[m] += gain * np.sin(ph) * np.exp(-tt * 9)

    def hat(at: float, gain: float = 0.12):
        nonlocal out
        dur = 0.06
        m = (t >= at) & (t < at + dur)
        tt = t[m] - at
        noise = rng.standard_normal(m.sum())
        out[m] += gain * noise * np.exp(-tt * 60)

    # sub drone under everything, gated to fade in and out
    drone = 0.16 * np.sin(2 * np.pi * 36.71 * t) + 0.08 * np.sin(2 * np.pi * 55.0 * t + 1.3)
    drone *= np.clip(t / 4, 0, 1) * np.clip((duration - t) / 3, 0, 1)
    out += drone

    # heartbeat pulse on every beat, up to the hit
    b = 0.0
    while b < hit - 0.01:
        kick(b, 0.75 if (round(b / beat) % 4 == 0) else 0.45)
        b += beat

    # ticking hats on eighth notes, getting busier toward the hit
    b = 0.0
    while b < hit - 0.01:
        dens = 0.10 + 0.25 * (b / max(hit, 1))
        if rng.random() < dens:
            hat(b, 0.07 + 0.06 * (b / max(hit, 1)))
        b += beat / 2

    # minor ostinato: D F A C, plucked, entering a third of the way in
    notes = [146.83, 174.61, 220.0, 261.63]  # D3 F3 A3 C4
    b = duration / 3
    i = 0
    while b < hit - 0.01:
        f = notes[i % 4]
        m = (t >= b) & (t < b + 0.8)
        tt = t[m] - b
        sig = np.sin(2 * np.pi * f * tt) + 0.35 * np.sin(2 * np.pi * 2 * f * tt)
        out[m] += (0.10 + 0.10 * (b / duration)) * sig * np.exp(-tt * 5)
        b += beat / 2
        i += 1

    # braams at 1/3 and 2/3, a low detuned stack with a slow swell
    for at, g in ((hit / 3, 0.30), (2 * hit / 3, 0.36)):
        e = env_ad(at, 0.06, 2.6)
        br = sum(np.sin(2 * np.pi * 73.42 * k * t + k) / k for k in (1, 2, 3, 4, 5))
        out += g * br * e

    # riser over the six seconds before the hit
    riser_start = max(hit - 6.0, hit * 0.7)
    m = (t >= riser_start) & (t < hit)
    if m.any():
        tt = t[m] - riser_start
        span = hit - riser_start
        f = 180 + 900 * (tt / span) ** 2
        sweep = np.sin(2 * np.pi * np.cumsum(f) / sr)
        noise = rng.standard_normal(m.sum())
        amp = (tt / span) ** 2.2
        out[m] += amp * (0.10 * sweep + 0.05 * noise)

    # final hit, then the tail fades out
    kick(hit, 1.0)
    m = (t >= hit)
    tt = t[m] - hit
    out[m] += 0.5 * np.sin(2 * np.pi * 32.7 * tt) * np.exp(-tt * 2.2)
    cym = rng.standard_normal(m.sum())
    out[m] += 0.18 * cym * np.exp(-tt * 1.6)

    # gentle limiter and stereo width
    out = np.tanh(out * 1.2) * 0.9
    delay = int(sr * 0.011)
    right = np.roll(out, delay) * 0.92
    stereo = np.stack([out, right], axis=1)
    peak = np.max(np.abs(stereo)) or 1.0
    return stereo / peak * 0.8

def write_wav(path: str, audio, sr: int = SR) -> None:
    np = _np()
    if np is None or audio is None:
        return
    data = np.clip(audio, -1, 1)
    pcm = (data * 32767).astype("<i2")
    with wave.open(path, "wb") as w:
        w.setnchannels(pcm.shape[1] if pcm.ndim == 2 else 1)
        w.setsampwidth(2)
        w.setframerate(sr)
        w.writeframes(pcm.tobytes())

def read_wav_f32(path: str, sr: int = SR):
    """Any audio file as (n, 2) float32 at sr, through ffmpeg."""
    np = _np()
    if np is None:
        return None
    p = subprocess.run(["ffmpeg", "-v", "error", "-i", path, "-f", "f32le", "-ac", "2", "-ar", str(sr), "pipe:1"],
                       stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    if p.returncode != 0 or not p.stdout:
        return None
    return np.frombuffer(p.stdout, dtype="<f4").reshape(-1, 2).copy()

def extract_audio_f32(src: str, start: float, end: float, sr: int = SR):
    np = _np()
    if np is None:
        return None
    p = subprocess.run(
        ["ffmpeg", "-v", "error", "-ss", fmt_num(start), "-t", fmt_num(max(0.0, end - start)), "-i", src,
         "-vn", "-f", "f32le", "-ac", "2", "-ar", str(sr), "pipe:1"],
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    if p.returncode != 0:
        return None
    return np.frombuffer(p.stdout, dtype="<f4").reshape(-1, 2).copy()

def build_audio(plan: dict, duration: float, out_wav: str, work: str) -> str | None:
    """Music + dialogue bites + impact sfx, ducked and mixed in numpy."""
    np = _np()
    if np is None:
        return None
    music_cfg = plan.get("music") or {}
    mode = music_cfg.get("mode", "score")
    music = None
    if mode == "file" and music_cfg.get("path"):
        music = read_wav_f32(music_cfg["path"])
    elif mode != "none":
        music = synth_score(duration, float(music_cfg.get("bpm") or 96), music_cfg.get("mood") or "trailer",
                            hit_at=(float(music_cfg["hitAt"]) if music_cfg.get("hitAt") is not None else None))
    if music is None:
        music = np.zeros((int(duration * SR), 2), dtype=np.float32)
    need = int(duration * SR)
    if len(music) < need:
        music = np.concatenate([music, np.zeros((need - len(music), 2), dtype=np.float32)])
    music = music[:need].astype(np.float64)
    # musical fades
    fade = int(0.8 * SR)
    music[:fade] *= np.linspace(0, 1, fade)[:, None]
    music[-fade:] *= np.linspace(1, 0, fade)[:, None]
    # duck under each bite (ramp down, hold, release)
    for b in plan.get("audio_bites") or []:
        at, ln = float(b.get("at") or 0), float(b.get("out") or 0) - float(b.get("in") or 0)
        s, e = int(max(0, at - 0.25) * SR), int(min(duration, at + ln + 0.6) * SR)
        n = e - s
        if n <= 0:
            continue
        ramp = min(4000, n)
        music[s:s + ramp] *= np.linspace(1, 0.4, ramp)[:, None]
        if n > ramp:
            music[s + ramp:e] *= 0.4
        tail = min(4000, n - ramp)
        if tail > 0:
            music[e - tail:e] *= np.linspace(0.4, 1, tail)[:, None]
    mix = music * float(music_cfg.get("gain") or 1.0)
    for b in plan.get("audio_bites") or []:
        bite = extract_audio_f32(b["src"], float(b.get("in") or 0), float(b.get("out") or 0))
        if bite is None or not len(bite):
            log(f"bite skipped (no audio): {b.get('src')}")
            continue
        at = int(float(b.get("at") or 0) * SR)
        end = min(len(mix), at + len(bite))
        if end <= at:
            continue
        gain = float(b.get("gain") or 1.0)
        mix[at:end] += bite[: end - at] * gain
    peak = np.max(np.abs(mix)) or 1.0
    mix = np.tanh(mix / peak * 1.1)
    write_wav(out_wav, mix.astype(np.float32))
    return out_wav

def normalize_audio(src: str, dst: str, target_lufs: float = -14.0, tp: float = -2.5) -> str:
    """Two-pass loudnorm so the mix lands at a measured loudness, not a guess."""
    p = run(["ffmpeg", "-hide_banner", "-i", src, "-af",
             f"loudnorm=I={target_lufs}:TP={tp}:LRA=11:print_format=json", "-f", "null", "-"])
    m = re.search(r"\{[^{}]*\"input_i\"[^{}]*\}", p.stderr or "", re.S)
    if not m:
        run_checked(["ffmpeg", "-y", "-v", "error", "-i", src, "-c:a", "pcm_s16le", dst])
        return dst
    d = json.loads(m.group(0))
    af = (f"loudnorm=I={target_lufs}:TP={tp}:LRA=11:"
          f"measured_I={d['input_i']}:measured_TP={d['input_tp']}:"
          f"measured_LRA={d['input_lra']}:measured_thresh={d['input_thresh']}:"
          f"offset={d['target_offset']}")
    run_checked(["ffmpeg", "-y", "-v", "error", "-i", src, "-af", af, "-ar", "48000", "-c:a", "pcm_s16le", dst])
    return dst

# --------------------------------------------------------------------------
# plan + render

def load_plan(path: str) -> dict:
    with open(path, encoding="utf-8") as f:
        plan = json.load(f)
    if not plan.get("segments"):
        die("plan has no segments")
    return plan

def seg_dur(seg: dict) -> float:
    kind = seg.get("kind", "clip")
    if kind in ("card", "black"):
        return float(seg.get("dur") or 0)
    speed = float(seg.get("speed") or 1.0)
    return max(0.0, (float(seg.get("out") or 0) - float(seg.get("in") or 0)) / speed)

def timeline(plan: dict) -> tuple[list[dict], float]:
    """Place every segment on the timeline by `at` (or back to back)."""
    segs = []
    cursor = 0.0
    for seg in plan["segments"]:
        s = dict(seg)
        at = float(seg["at"]) if seg.get("at") is not None else cursor
        dur = seg_dur(s)
        s["_at"], s["_dur"] = at, dur
        segs.append(s)
        cursor = at + dur
    end = cursor
    for c in plan.get("cards") or []:
        end = max(end, float(c.get("at") or 0) + float(c.get("dur") or 0))
    if plan.get("endcard"):
        end = max(end, float(plan["endcard"].get("at") or 0) + float(plan["endcard"].get("dur") or 0))
    if plan.get("duration"):
        end = max(end, float(plan["duration"]))
    return segs, end

def render_segment(seg: dict, plan: dict, work: str, idx: int, w: int, h: int, fps: float, preset: str, crf: int) -> str:
    out = os.path.join(work, f"seg_{idx:03d}.mp4")
    kind = seg.get("kind", "clip")
    base = ["ffmpeg", "-y", "-v", "error"]
    enc = ["-c:v", "libx264", "-preset", preset, "-crf", str(crf), "-pix_fmt", "yuv420p",
           "-r", fmt_num(fps), "-video_track_timescale", str(int(fps * 1000)), "-an"]
    if kind == "black":
        run_checked(base + ["-f", "lavfi", "-i", f"color=c=black:s={w}x{h}:r={fmt_num(fps)}:d={fmt_num(seg['_dur'])}"] + enc + [out])
        return out
    if kind == "card":
        img = card_image(seg.get("style") or "plain", seg.get("lines") or [], seg.get("sub"), w, h)
        frames = write_frames_png(img, 1, work, f"card_{idx:03d}")
        run_checked(base + ["-loop", "1", "-i", frames[0], "-t", fmt_num(seg["_dur"])] + enc + [out])
        return out
    # clip
    src = seg["src"]
    speed = float(seg.get("speed") or 1.0)
    chain = [fit_chain(w, h, float(seg.get("zoom") or 1.0), seg.get("focus") or (0.5, 0.5), fps)]
    if speed != 1.0:
        chain.insert(0, f"setpts=PTS/{fmt_num(speed)}")
    grade = GRADES.get(seg.get("grade") or "none", "")
    if grade:
        chain.append(grade)
    if seg.get("grain"):
        chain.append("noise=alls=7:allf=t+u")
    if seg.get("vignette"):
        chain.append("vignette=PI/4.6")
    vf = ",".join(chain)
    # -t (a duration), not -to: with -ss before -i, -to is ambiguous about
    # whether it counts from the seek point or the file start.
    run_checked(base + ["-ss", fmt_num(float(seg.get("in") or 0)), "-t", fmt_num(float(seg.get("out") or 0) - float(seg.get("in") or 0)),
                        "-i", src, "-vf", vf] + enc + [out])
    return out

def concat_segments(files: list[str], out: str, work: str) -> str:
    lst = os.path.join(work, "concat.txt")
    with open(lst, "w", encoding="utf-8") as f:
        for p in files:
            f.write(f"file '{p}'\n")
    run_checked(["ffmpeg", "-y", "-v", "error", "-f", "concat", "-safe", "0", "-i", lst, "-c", "copy", out])
    return out

def render_plan(plan: dict, out_dir: str, fast: bool = False, preview: bool = False) -> dict:
    w, h = int(plan.get("width") or 1920), int(plan.get("height") or 1080)
    fps = float(plan.get("fps") or 30)
    if preview:
        w, h = (w // 2) // 2 * 2, (h // 2) // 2 * 2
    preset = "veryfast" if fast else "medium"
    crf = 20 if fast else 17
    os.makedirs(out_dir, exist_ok=True)
    work = tempfile.mkdtemp(prefix="ve-", dir=out_dir)
    try:
        segs, duration = timeline(plan)
        log(f"timeline: {len(segs)} segments, {duration:.1f}s at {w}x{h}@{fmt_num(fps)}")
        files = []
        for i, seg in enumerate(segs):
            log(f"  [{i + 1}/{len(segs)}] {seg.get('kind', 'clip')} {seg.get('src') or seg.get('lines') or ''} ({seg['_dur']:.2f}s)")
            files.append(render_segment(seg, plan, work, i, w, h, fps, preset, crf))
        body = concat_segments(files, os.path.join(work, "body.mp4"), work)

        # overlays: lower thirds and cast names over footage
        overlays = []
        for c in plan.get("cards") or []:
            if c.get("over"):
                img = (lower_third_image(c["lines"][0], c.get("sub") or "", w, h) if c.get("style") == "lower"
                       else card_image("cast" if c.get("style") == "cast" else "plain", c.get("lines") or [], c.get("sub"), w, h))
                p = os.path.join(work, f"ov_{len(overlays):02d}.png")
                img.save(p)
                overlays.append((p, float(c["at"]), float(c.get("dur") or 3)))

        audio = build_audio(plan, duration, os.path.join(work, "mix.wav"), work)
        norm = normalize_audio(audio, os.path.join(work, "mix_norm.wav")) if audio else None

        slug = re.sub(r"[^a-z0-9]+", "-", (plan.get("name") or "edit").lower()).strip("-") or "edit"
        final = os.path.join(out_dir, f"{slug}.mp4")
        cmd = ["ffmpeg", "-y", "-v", "error", "-i", body]
        for p, _, _ in overlays:
            cmd += ["-loop", "1", "-i", p]
        if norm:
            cmd += ["-i", norm]
        chain, last = [], "0:v"
        for i, (_, at, dur) in enumerate(overlays):
            fade = min(0.35, dur / 3)
            chain.append(
                f"[{i + 1}:v]format=rgba,fade=in:st={fmt_num(at)}:d={fmt_num(fade)}:alpha=1,"
                f"fade=out:st={fmt_num(at + dur - fade)}:d={fmt_num(fade)}:alpha=1[o{i}]")
            chain.append(f"[{last}][o{i}]overlay=enable='between(t,{fmt_num(at)},{fmt_num(at + dur)})':x=0:y=0[v{i}]")
            last = f"v{i}"
        chain.append(f"[{last}]format=yuv420p[vout]")
        if norm:
            # loudnorm guarantees -1 dBTP in the WAV; the AAC encode can still
            # overshoot, so a limiter holds the delivered file under full scale.
            chain.append(f"[{len(overlays) + 1}:a]alimiter=limit=0.75:level=false[aout]")
        cmd += ["-filter_complex", ";".join(chain), "-map", "[vout]"]
        if norm:
            cmd += ["-map", "[aout]", "-c:a", "aac", "-b:a", "192k"]
        cmd += ["-c:v", "libx264", "-preset", preset, "-crf", str(crf), "-r", fmt_num(fps),
                "-movflags", "+faststart", "-shortest", final]
        run_checked(cmd)
        poster = os.path.join(out_dir, "poster.jpg")
        run(["ffmpeg", "-y", "-v", "error", "-ss", fmt_num(min(duration * 0.45, duration - 1)), "-i", final,
             "-frames:v", "1", "-q:v", "3", poster])
        qa = qa_report(final)
        with open(os.path.join(out_dir, "qa.json"), "w", encoding="utf-8") as f:
            json.dump(qa, f, indent=1)
        log(f"done: {final}")
        return {"video": final, "poster": poster, "qa": qa, "duration": duration}
    finally:
        shutil.rmtree(work, ignore_errors=True)

# --------------------------------------------------------------------------
# analyze

def detect_shots(path: str, threshold: float = 10.0) -> list[float]:
    p = run(["ffmpeg", "-v", "info", "-i", path, "-vf", f"scdet=threshold={threshold}", "-f", "null", "-"])
    return [round(float(m), 2) for m in re.findall(r"lavfi\.scd\.time: ([\d.]+)", p.stderr or "")]

def energy_curve(path: str, hop: float = 0.5):
    np = _np()
    if np is None:
        return []
    p = subprocess.run(["ffmpeg", "-v", "error", "-i", path, "-vn", "-ac", "1", "-ar", "8000", "-f", "f32le", "pipe:1"],
                       stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    if p.returncode != 0 or not p.stdout:
        return []
    x = np.frombuffer(p.stdout, dtype="<f4")
    step = int(8000 * hop)
    return [round(float(np.sqrt(np.mean(x[i:i + step] ** 2))), 4) for i in range(0, len(x) - step + 1, step)]

def beat_times(path: str) -> list[float]:
    try:
        import librosa  # type: ignore
    except Exception:
        return []
    try:
        y, sr = librosa.load(path, sr=22050, mono=True)
        tempo, frames = librosa.beat.beat_track(y=y, sr=sr)
        return [round(float(t), 2) for t in librosa.frames_to_time(frames, sr=sr)]
    except Exception:
        return []

def contact_sheet(path: str, out: str, count: int = 8, cols: int = 4) -> str:
    dur = probe_one(path)["duration"] or 1.0
    work = tempfile.mkdtemp(prefix="ve-sheet-")
    try:
        for i in range(count):
            t = dur * (i + 0.5) / count
            run(["ffmpeg", "-y", "-v", "error", "-ss", fmt_num(t), "-i", path, "-frames:v", "1",
                 "-vf", "scale=320:-2", os.path.join(work, f"{i:02d}.jpg")])
        files = sorted(glob.glob(os.path.join(work, "*.jpg")))
        if not files:
            return out
        rows = math.ceil(len(files) / cols)
        run(["ffmpeg", "-y", "-v", "error", "-pattern_type", "glob", "-i", os.path.join(work, "*.jpg"),
             "-filter_complex", f"tile={cols}x{rows}:padding=4", "-frames:v", "1", out])
        return out
    finally:
        shutil.rmtree(work, ignore_errors=True)

def transcribe(path: str, out_dir: str, model: str = "base") -> str | None:
    if not which("whisper"):
        return None
    p = run(["whisper", path, "--model", model, "--language", "en", "--output_format", "srt",
             "--output_dir", out_dir, "--fp16", "False"])
    srt = os.path.join(out_dir, os.path.splitext(os.path.basename(path))[0] + ".srt")
    return srt if os.path.exists(srt) else None

def srt_segments(srt: str) -> list[dict]:
    segs = []
    try:
        text = open(srt, encoding="utf-8").read().replace("\r\n", "\n")
    except OSError:
        return segs
    for block in re.split(r"\n\s*\n", text.strip()):
        lines = block.split("\n")
        m = next((re.match(r"(\d+):(\d+):(\d+)[,.](\d+)\s*-->\s*(\d+):(\d+):(\d+)[,.](\d+)", l) for l in lines if "-->" in l), None)
        if not m:
            continue
        g = [int(x) for x in m.groups()]
        start = g[0] * 3600 + g[1] * 60 + g[2] + g[3] / 1000
        end = g[4] * 3600 + g[5] * 60 + g[6] + g[7] / 1000
        body = " ".join(l.strip() for l in lines if l.strip() and "-->" not in l and not l.strip().isdigit())
        if body:
            segs.append({"in": round(start, 2), "out": round(end, 2), "text": body})
    return segs

def analyze(folder: str, out_dir: str | None = None, transcribe_all: bool = False, model: str = "base") -> dict:
    files = media_files(folder, "v")
    if not files:
        die(f"no video files in {folder}")
    out = out_dir or os.path.join(folder, "out", "analysis")
    os.makedirs(out, exist_ok=True)
    result = {"folder": os.path.abspath(folder), "files": []}
    for i, f in enumerate(files):
        log(f"analyze [{i + 1}/{len(files)}] {os.path.basename(f)}")
        info = probe_one(f)
        info["shots"] = detect_shots(f)
        info["energy"] = energy_curve(f)
        info["beats"] = beat_times(f)[:200]
        info["sheet"] = contact_sheet(f, os.path.join(out, os.path.splitext(os.path.basename(f))[0] + "-sheet.jpg"))
        if transcribe_all:
            srt = transcribe(f, out, model)
            info["transcript"] = srt_segments(srt) if srt else []
        result["files"].append(info)
    with open(os.path.join(out, "analysis.json"), "w", encoding="utf-8") as fh:
        json.dump(result, fh, indent=1)
    log(f"analysis written to {out}")
    return result

# --------------------------------------------------------------------------
# auto: a decent cut from a folder and a brief

TRAILER_HOOKS = ["SOMETHING IS HAPPENING.", "THIS IS NOT A CHATBOT.", "MEET THE DESK."]

# --------------------------------------------------------------------------
# storyboard

def _mmss(x: str) -> float:
    parts = x.strip().split(":")
    try:
        sec = 0.0
        for p in parts:
            sec = sec * 60 + float(p)
        return sec
    except ValueError:
        return 0.0

def parse_storyboard(path: str) -> dict:
    """A storyboard as structure, never invented: title, total and ordered beats.

    JSON: {"title": "...", "duration": 42, "shots": [{"text": "...", "dur": 3,
    "src": "...", "in": 0, "out": 3, "card": true}]} (shots/beats/scenes).
    Text or Markdown: `# Title` is the title, `TOTAL: 42s` the length, and each
    other non-empty line is one beat (bullets and numbering stripped). A
    leading range `0:04-0:08` or a `(2.5s)` sets its length; a beat that starts
    `CARD:` or `TITLE:` becomes a title card. Unreadable input returns {}.
    """
    try:
        with open(path, encoding="utf-8") as f:
            text = f.read()
    except OSError:
        return {}
    beats: list[dict] = []
    title = None
    total = None
    if path.lower().endswith(".json"):
        try:
            data = json.loads(text)
        except ValueError:
            return {}
        shots = data.get("shots") or data.get("beats") or data.get("scenes") or []
        for s in shots:
            if isinstance(s, str):
                s = {"text": s}
            if not isinstance(s, dict):
                continue
            b = {
                "text": str(s.get("text") or s.get("shot") or s.get("description") or s.get("action") or s.get("caption") or "").strip(),
                "dur": float(s.get("dur") or s.get("duration") or 0) or None,
                "src": s.get("src") or s.get("file"),
                "in": s.get("in"),
                "out": s.get("out"),
                "card": bool(s.get("card") or s.get("title")),
            }
            if b["text"] or b["src"]:
                beats.append(b)
        return {"title": data.get("title") or data.get("name"), "duration": data.get("duration") or data.get("total"), "beats": beats}
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("```"):
            continue
        if line.startswith("#"):
            if title is None:
                title = line.lstrip("# ").strip() or None
            continue
        m = re.match(r"(?i)^total\s*[:=]\s*([\d.]+)\s*(?:s|sec|seconds)?", line)
        if m:
            total = float(m.group(1))
            continue
        body = re.sub(r"^[-*\u2022]\s*|^\d+[.)]\s*", "", line)
        dur = None
        r = re.match(r"^\[?(\d+:\d{2}(?:\.\d+)?)\s*[-\u2013\u2014]\s*(\d+:\d{2}(?:\.\d+)?)\]?\s*[:\u2013-]?\s*", body)
        if r:
            dur = max(0.5, _mmss(r.group(2)) - _mmss(r.group(1)))
            body = body[r.end():]
        if dur is None:
            d = re.search(r"\((\d+(?:\.\d+)?)\s*(?:s|sec|seconds)\)", body, re.I)
            if d:
                dur = float(d.group(1))
                body = (body[:d.start()] + body[d.end():]).strip()
        if not body:
            continue
        card = bool(re.match(r"^(card|title)\s*:", body, re.I))
        if card:
            body = re.sub(r"^(card|title)\s*:\s*", "", body, flags=re.I)
        beats.append({"text": body, "dur": dur, "card": card})
    return {"title": title, "duration": total, "beats": beats}

def pick_windows(info: dict, count: int, min_len: float = 1.0, max_len: float = 3.0, rng: random.Random | None = None) -> list[dict]:
    """Split a file into shot windows and rank them by audio energy."""
    rng = rng or random.Random(1)
    shots = [0.0] + [s for s in info.get("shots") or [] if 0 < s < info["duration"]] + [info["duration"]]
    energy = info.get("energy") or []
    hop = 0.5
    wins = []
    for a, b in zip(shots, shots[1:]):
        ln = b - a
        if ln < min_len:
            continue
        take = min(max_len, max(min_len, ln))
        start = a + max(0.0, (ln - take) * rng.random())
        mid = int((start + take / 2) / hop)
        e = energy[mid] if 0 <= mid < len(energy) else 0.0
        if take > 0.5:
            wins.append({"src": info["path"], "in": round(start, 2), "out": round(start + take, 2), "energy": e})
    return wins

def build_auto_plan(folder: str, brief: str, style: str = "trailer", duration: float | None = None,
                    aspect: str = "16:9", title: str | None = None, music: str | None = None,
                    seed: int = 1, cast: list[dict] | None = None, storyboard: dict | None = None) -> dict:
    sb = storyboard or {}
    title = title or sb.get("title")
    if duration is None:
        duration = float(sb.get("duration") or 60)
    beats = [b for b in (sb.get("beats") or []) if b.get("text") or b.get("src")]
    files = [probe_one(f) for f in media_files(folder, "v")]
    if not files:
        die(f"no video files in {folder}")
    rng = random.Random(seed)
    w, h = aspect_size(aspect)
    fps = 30.0
    # gather candidate windows across every file, best energy first but keeping variety
    pool = []
    for info in files:
        pool += pick_windows(info, 6, 1.2, 3.2, rng)
    pool.sort(key=lambda x: x["energy"], reverse=True)
    rng.shuffle(pool[: max(12, len(pool) // 2)])
    # timeline budget
    hook = min(3.5, duration * 0.1)
    end_dur = min(7.0, max(2.5, duration * 0.12))
    body = duration - hook - end_dur
    segments = [{"kind": "card", "style": "hook", "lines": [(title or TRAILER_HOOKS[0]).upper() if beats else TRAILER_HOOKS[0]], "dur": hook, "at": 0}]
    cards: list[dict] = []
    at = hook
    if beats:
        # The storyboard is the structure: one beat after another, its length
        # when it gave one (a range, (2.5s), or dur), else an equal share.
        weights = [float(b.get("dur") or 0) or 1.0 for b in beats]
        total_w = sum(weights)
        for bi, b in enumerate(beats):
            share = body * weights[bi] / total_w
            if share < 0.3:
                continue
            if b.get("card"):
                segments.append({"kind": "card", "style": "plain", "lines": [b["text"]], "dur": round(share, 2), "at": round(at, 3)})
                at += share
                continue
            if b.get("src") and b.get("in") is not None and b.get("out") is not None:
                src = str(b["src"])
                if not os.path.isabs(src):
                    src = os.path.join(folder, src)
                seg = {"kind": "clip", "src": src, "in": float(b["in"]), "out": float(b["out"]),
                       "at": round(at, 3), "zoom": 1.04, "focus": [0.5, 0.45],
                       "grade": "warm" if bi % 2 else "none", "vignette": True}
            else:
                win = pool[bi % len(pool)]
                ln = min(win["out"] - win["in"], share)
                seg = {"kind": "clip", "src": win["src"], "in": win["in"], "out": round(win["in"] + ln, 2),
                       "at": round(at, 3), "zoom": round(rng.uniform(1.02, 1.14), 3),
                       "focus": [round(rng.uniform(0.38, 0.62), 3), round(rng.uniform(0.32, 0.5), 3)],
                       "grade": "warm" if bi % 3 else "cool", "grain": False, "vignette": True}
            segments.append(seg)
            at += seg_dur(seg)
    i = 0
    while at < hook + body - 0.2 and i < len(pool):
        win = pool[i % len(pool)]
        ln = min(win["out"] - win["in"], body - (at - hook))
        if ln < 0.5:
            break
        seg = {"kind": "clip", "src": win["src"], "in": win["in"], "out": round(win["in"] + ln, 2),
               "at": round(at, 3), "zoom": round(rng.uniform(1.02, 1.18), 3),
               "focus": [round(rng.uniform(0.35, 0.65), 3), round(rng.uniform(0.3, 0.5), 3)],
               "grade": "warm" if i % 3 else "cool", "grain": False, "vignette": True}
        segments.append(seg)
        at += ln
        i += 1
    end_at = max(at, duration - end_dur)
    if at < end_at:
        segments.append({"kind": "black", "dur": end_at - at, "at": at})
    lines = [title or (brief.strip().split(".")[0][:48].upper() or "IMPERIAL DAILY")]
    sub = brief.strip()[:90]
    if title and sub.lower() == title.lower():
        sub = ""
    # The end card is a segment, not a plan field: only segments render.
    segments.append({"kind": "card", "style": "end", "lines": lines,
                     "sub": sub, "dur": duration - end_at, "at": end_at})
    plan = {
        "version": 1, "name": title or "auto-edit", "style": style, "aspect": aspect,
        "width": w, "height": h, "fps": fps, "duration": duration, "source": os.path.abspath(folder),
        "music": {"mode": "file", "path": music} if music else {"mode": "score", "bpm": 96},
        "segments": segments, "cards": cards,
    }
    if cast:
        plan["cards"].append({"at": hook + 0.4, "dur": 3.0, "style": "cast", "over": True,
                              "lines": [c["name"] for c in cast][:5], "sub": "THE CAST"})
    return plan

# --------------------------------------------------------------------------
# qa

def measure_loudness(path: str) -> dict:
    p = run(["ffmpeg", "-hide_banner", "-i", path, "-af", "loudnorm=print_format=json", "-f", "null", "-"])
    m = re.search(r"\{[^{}]*\"input_i\"[^{}]*\}", p.stderr or "", re.S)
    if not m:
        return {}
    d = json.loads(m.group(0))
    return {"lufs": float(d.get("input_i") or 0), "truePeak": float(d.get("input_tp") or 0)}

def qa_report(path: str) -> dict:
    info = probe_one(path)
    frames = []
    work = tempfile.mkdtemp(prefix="ve-qa-")
    try:
        for i in range(6):
            t = info["duration"] * (i + 0.5) / 6
            p = os.path.join(work, f"{i}.jpg")
            run(["ffmpeg", "-y", "-v", "error", "-ss", fmt_num(t), "-i", path, "-frames:v", "1", "-vf", "scale=240:-2", p])
            if os.path.exists(p):
                frames.append(p)
        black = run(["ffmpeg", "-hide_banner", "-i", path, "-vf", "blackdetect=d=0.2:pix_th=0.08", "-f", "null", "-"])
        blacks = [round(float(x), 2) for x in re.findall(r"black_start:([\d.]+)", black.stderr or "")]
        loud = measure_loudness(path)
        verdict = "ok"
        if not info["hasVideo"] or info["duration"] <= 0:
            verdict = "no video"
        elif loud and (loud["lufs"] > -8 or loud["lufs"] < -30):
            verdict = f"loudness off target ({loud['lufs']} LUFS)"
        return {"path": info["path"], "duration": info["duration"], "width": info["width"], "height": info["height"],
                "fps": info["fps"], "vcodec": info["vcodec"], "acodec": info["acodec"], "bytes": info["bytes"],
                "loudness": loud, "blackStarts": blacks[:20], "verdict": verdict}
    finally:
        shutil.rmtree(work, ignore_errors=True)

# --------------------------------------------------------------------------
# cli

def main(argv: list[str]) -> int:
    for b in ("ffmpeg", "ffprobe"):
        if not which(b):
            die(f"{b} is not installed. Install it first (brew install ffmpeg).")
    ap = argparse.ArgumentParser(prog="ve.py", description="Imperial Daily's local video-edit engine")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p = sub.add_parser("probe")
    p.add_argument("paths", nargs="+")

    p = sub.add_parser("analyze")
    p.add_argument("folder")
    p.add_argument("--out")
    p.add_argument("--transcribe", action="store_true")
    p.add_argument("--model", default="base")

    p = sub.add_parser("render")
    p.add_argument("plan")
    p.add_argument("--out")
    p.add_argument("--fast", action="store_true")
    p.add_argument("--preview", action="store_true")

    p = sub.add_parser("auto")
    p.add_argument("folder")
    p.add_argument("--brief", default="")
    p.add_argument("--style", default="trailer")
    p.add_argument("--duration", type=float, default=None,
                   help="seconds; the storyboard's own total when omitted")
    p.add_argument("--aspect", default="16:9")
    p.add_argument("--title")
    p.add_argument("--music")
    p.add_argument("--storyboard", help="a storyboard (md/txt/json): shot order, lengths, title cards, exact clips")
    p.add_argument("--seed", type=int, default=1)
    p.add_argument("--out")
    p.add_argument("--fast", action="store_true")
    p.add_argument("--plan-only", action="store_true")

    p = sub.add_parser("storyboard")
    p.add_argument("path", help="a storyboard (md/txt/json), printed as the structure auto reads")

    p = sub.add_parser("qa")
    p.add_argument("video")

    a = ap.parse_args(argv)
    if a.cmd == "probe":
        print(json.dumps([probe_one(x) for x in a.paths], indent=1))
    elif a.cmd == "analyze":
        print(json.dumps(analyze(a.folder, a.out, a.transcribe, a.model)["folder"]))
    elif a.cmd == "render":
        plan = load_plan(a.plan)
        out = a.out or os.path.join(os.path.dirname(os.path.abspath(a.plan)), "render")
        print(json.dumps(render_plan(plan, out, a.fast, a.preview), indent=1))
    elif a.cmd == "auto":
        sb = parse_storyboard(a.storyboard) if a.storyboard else None
        if a.storyboard and sb:
            log(f"storyboard: {len(sb.get('beats') or [])} beat(s)"
                + (f", {sb['duration']:.0f}s" if sb.get("duration") else ""))
        brief = a.brief or (sb or {}).get("title") or "a short video"
        plan = build_auto_plan(a.folder, brief, a.style, a.duration, a.aspect, a.title, a.music, a.seed, storyboard=sb)
        out = a.out or os.path.join(a.folder, "out", re.sub(r"[^a-z0-9]+", "-", (a.title or plan.get("name") or "edit").lower()).strip("-"))
        os.makedirs(out, exist_ok=True)
        plan_path = os.path.join(out, "plan.json")
        with open(plan_path, "w", encoding="utf-8") as f:
            json.dump(plan, f, indent=1)
        log(f"plan: {plan_path}")
        if a.plan_only:
            print(json.dumps({"plan": plan_path}))
            return 0
        print(json.dumps(render_plan(plan, out, a.fast), indent=1))
    elif a.cmd == "storyboard":
        print(json.dumps(parse_storyboard(a.path), indent=1))
    elif a.cmd == "qa":
        print(json.dumps(qa_report(a.video), indent=1))
    return 0

if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
