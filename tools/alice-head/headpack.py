#!/usr/bin/env python3
"""Shared helpers for the fitted-head packs: texture framing and background.

The mesh's photo UVs are in the frame of the whole source image, so the
texture must be saved in that same frame - a plain face crop puts the
photo's eyes where the mesh's forehead is. These helpers keep the two in
lockstep: pick one square box around the projected face, remap the UVs
into it, and crop every texture (closed, open) with the same box.
"""
import numpy as np
from PIL import Image


def square_box(px: np.ndarray, py: np.ndarray, width: int, height: int,
               pad: float = 0.6, snap: int = 16) -> tuple[int, int, int, int]:
    """A square, image-clamped box around the projected face, in pixels.

    `pad` is the extra margin as a fraction of the face's own size, so hair
    and chin stay inside the texture.
    """
    x0, y0 = np.percentile(px, 2), np.percentile(py, 2)
    x1, y1 = np.percentile(px, 98), np.percentile(py, 98)
    cx, cy = (x0 + x1) / 2.0, (y0 + y1) / 2.0
    size = max(x1 - x0, y1 - y0) * (1.0 + 2.0 * pad)
    size = min(max(size, 64.0), float(min(width, height)))
    size = max(snap, int(round(size / snap)) * snap)
    x = int(round(cx - size / 2.0))
    y = int(round(cy - size / 2.0))
    x = max(0, min(x, width - size))
    y = max(0, min(y, height - size))
    return x, y, size, size


def remap_uv(uv: np.ndarray, box: tuple[int, int, int, int],
             width: int, height: int) -> np.ndarray:
    """Photo UVs (u, v with v bottom-up) into a pixel-space crop box."""
    x, y, w, h = box
    px = uv[:, 0] * width
    py = (1.0 - uv[:, 1]) * height
    out = np.empty_like(uv)
    out[:, 0] = (px - x) / w
    out[:, 1] = 1.0 - (py - y) / h
    return out


def crop(img: Image.Image, box: tuple[int, int, int, int]) -> Image.Image:
    x, y, w, h = box
    return img.convert("RGB").crop((x, y, x + w, y + h))


def fill_background(img: Image.Image, white: int = 232, chroma: int = 14) -> Image.Image:
    """Replace the studio-white backdrop with the hair/skin tone around it.

    The mesh's silhouette samples the texture at its edges; leaving the
    white there draws a white halo around the head. Only near-white pixels
    connected to the image border are replaced - white teeth and eye
    highlights inside the face stay.
    """
    a = np.asarray(img.convert("RGB")).astype(np.float32)
    near_white = (a.min(axis=2) > white) & ((a.max(axis=2) - a.min(axis=2)) < chroma)
    if not near_white.any():
        return img
    try:
        from scipy import ndimage
    except ImportError:  # no scipy: only strip a plain uniform border colour
        return img
    lab, _ = ndimage.label(near_white)
    border = np.unique(np.concatenate([lab[0], lab[-1], lab[:, 0], lab[:, -1]]))
    border = border[border > 0]
    if border.size == 0:
        return img
    bg = np.isin(lab, border)
    dist, (iy, ix) = ndimage.distance_transform_edt(bg, return_indices=True)
    filled = a[iy, ix]
    w = np.clip(dist / 2.5, 0.0, 1.0)[..., None]
    out = a * (1.0 - w) + filled * w
    return Image.fromarray(np.clip(out, 0, 255).astype(np.uint8))
