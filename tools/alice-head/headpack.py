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
    return _fill_from(img, a, bg)


def fill_colored_background(img: Image.Image) -> Image.Image:
    """Replace a plain warm wall behind a selfie with the colour just inside the
    silhouette.

    A home capture has no studio white to key out: the wall is smooth beige
    (green and blue only a little below red) and the mesh's silhouette samples
    it around the hair, cheeks and collar, drawing a light halo. Skin is far
    more saturated, so the wall alone is keyed by its colour and painted over
    with the nearest non-wall pixel; specify it with `--colored-backdrop`.
    """
    a = np.asarray(img.convert("RGB")).astype(np.float32)
    r, g, b = a[..., 0], a[..., 1], a[..., 2]
    mn = a.min(axis=2)
    mx = a.max(axis=2)
    wall = ((mn > 120) & ((mx - mn) < 62) & ((r - g) > -2) & ((r - g) < 26)
            & ((g - b) > 6) & ((g - b) < 40))
    if not wall.any() or wall.all():
        return img
    from scipy import ndimage
    # Only real backdrop: the wall touches the frame or is a large pocket
    # behind the head; the shirt's light plaid squares are small and stay.
    lab, n = ndimage.label(wall)
    if n:
        sizes = np.bincount(lab.ravel())
        border = np.zeros(n + 1, dtype=bool)
        border[1:] = sizes[1:] > 0.004 * wall.size
        for edge in (lab[0], lab[-1], lab[:, 0], lab[:, -1]):
            border[np.unique(edge)] = True
        border[0] = False
        wall = border[lab]
    # Grow a short way into the wall's pinkish/shadowed rim, which misses the
    # keying test, but never into bright skin highlights far from the wall.
    loose = ((mn > 110) & ((mx - mn) < 62) & ((r - g) > -2) & ((r - g) < 26)
             & ((g - b) > -12) & ((g - b) < 40))
    wall |= loose & ndimage.binary_dilation(wall, iterations=14)
    return _fill_from(img, a, wall)


def _fill_from(img: Image.Image, a: np.ndarray, bg: np.ndarray) -> Image.Image:
    try:
        from scipy import ndimage
    except ImportError:
        return img
    # Close pin-holes in the keyed backdrop. Everything that is not a few
    # pixels inside the subject is filled: the wall's own colour gradient
    # (which just fails the keying test) must not become the "foreground".
    bg = ndimage.binary_closing(bg, structure=np.ones((5, 5), dtype=bool))
    deep = ndimage.binary_erosion(~bg, iterations=3)
    hole = ~deep
    if not deep.any() or not hole.any():
        return img
    _, (iy, ix) = ndimage.distance_transform_edt(~deep, return_indices=True)
    out = a.copy()
    out[hole] = a[iy[hole], ix[hole]]
    return Image.fromarray(np.clip(out, 0, 255).astype(np.uint8))
