#!/usr/bin/env python3
"""Render a fitted head pack to a PNG - a quick, local look at a build.

The exported vertices are already in the viewer's camera space (Y up, Z
toward the viewer), so a z-buffered orthographic rasterizer with the pack's
own photo texture is enough to check that eyes land on eyes and lips on
lips. No browser, no dev server.

Usage:
  preview_pack.py PACK_DIR PREFIX OUT.png [--morph name=value ...]
                  [--open 0..1] [--size 512]

--open cross-fades the texture to the open-mouth photo exactly as the orb
does, so the speech frame can be checked too.
"""
import argparse
import json
import pathlib

import numpy as np
from PIL import Image

ap = argparse.ArgumentParser()
ap.add_argument("pack")
ap.add_argument("prefix")
ap.add_argument("out")
ap.add_argument("--morph", action="append", default=[])
ap.add_argument("--open", type=float, default=0.0)
ap.add_argument("--size", type=int, default=512)
args = ap.parse_args()

pack = pathlib.Path(args.pack)
meta = json.loads((pack / f"{args.prefix}.json").read_text())
raw = (pack / f"{args.prefix}.bin").read_bytes()
V, T, M = meta["vertexCount"], meta["triangleCount"], len(meta["morphNames"])
off = 0


def take(dtype, n):
    global off
    a = np.frombuffer(raw, dtype, n, off)
    off += n * np.dtype(dtype).itemsize
    return a


pos = take("<f4", V * 3).reshape(V, 3).astype(np.float64).copy()
idx = take("<u4", T * 3).reshape(T, 3)
morphs = take("<f4", M * V * 3).reshape(M, V, 3).astype(np.float64)
take("<f4", V * 3)  # colours
uv = take("<f4", V * 2).reshape(V, 2).astype(np.float64).copy()
uv_open = take("<f4", V * 2).reshape(V, 2).astype(np.float64).copy() if meta.get("hasOpenUV") else None

infl = np.zeros(M)
for spec in args.morph:
    name, val = spec.split("=")
    infl[meta["morphNames"].index(name)] = float(val)
pos += np.einsum("m,mvc->vc", infl, morphs)

tex = np.asarray(Image.open(pack / (args.prefix.split("-")[0] + "-photo.jpg")).convert("RGB"), dtype=np.float32)
if uv_open is not None and args.open > 0:
    tex_o = np.asarray(Image.open(pack / (args.prefix.split("-")[0] + "-photo-open.jpg")).convert("RGB"), dtype=np.float32)
    if tex_o.shape == tex.shape:
        k = args.open
        tex = tex * (1 - k) + tex_o * k
        uv = uv * (1 - k) + uv_open * k
TH, TW = tex.shape[:2]

S = args.size
x, y, z = pos[:, 0], pos[:, 1], pos[:, 2]
span = max(x.max() - x.min(), y.max() - y.min()) * 1.08
cx, cy = (x.max() + x.min()) / 2, (y.max() + y.min()) / 2
sx = (x - cx) / span * S + S / 2
sy = S / 2 - (y - cy) / span * S

img = np.zeros((S, S, 3), dtype=np.float32)
zbuf = np.full((S, S), -np.inf)

for tri in idx:
    a, b, c = tri
    X = np.array([sx[a], sx[b], sx[c]])
    Y = np.array([sy[a], sy[b], sy[c]])
    Z = np.array([z[a], z[b], z[c]])
    U = np.array([uv[a], uv[b], uv[c]])
    x0, x1 = int(max(0, np.floor(X.min()))), int(min(S - 1, np.ceil(X.max())))
    y0, y1 = int(max(0, np.floor(Y.min()))), int(min(S - 1, np.ceil(Y.max())))
    if x1 < x0 or y1 < y0:
        continue
    den = (Y[1] - Y[2]) * (X[0] - X[2]) + (X[2] - X[1]) * (Y[0] - Y[2])
    if abs(den) < 1e-9:
        continue
    gx, gy = np.meshgrid(np.arange(x0, x1 + 1) + 0.5, np.arange(y0, y1 + 1) + 0.5)
    w0 = ((Y[1] - Y[2]) * (gx - X[2]) + (X[2] - X[1]) * (gy - Y[2])) / den
    w1 = ((Y[2] - Y[0]) * (gx - X[2]) + (X[0] - X[2]) * (gy - Y[2])) / den
    w2 = 1 - w0 - w1
    m = (w0 >= 0) & (w1 >= 0) & (w2 >= 0)
    if not m.any():
        continue
    zz = w0 * Z[0] + w1 * Z[1] + w2 * Z[2]
    uu = w0 * U[0, 0] + w1 * U[1, 0] + w2 * U[2, 0]
    vv = w0 * U[0, 1] + w1 * U[1, 1] + w2 * U[2, 1]
    sub = zbuf[y0:y1 + 1, x0:x1 + 1]
    win = m & (zz > sub)
    if not win.any():
        continue
    sub[win] = zz[win]
    tx = np.clip((uu[win] * TW).astype(int), 0, TW - 1)
    ty = np.clip(((1 - vv[win]) * TH).astype(int), 0, TH - 1)
    region = img[y0:y1 + 1, x0:x1 + 1]
    region[win] = tex[ty, tx]

Image.fromarray(np.clip(img, 0, 255).astype(np.uint8)).resize((S, S), Image.LANCZOS).save(args.out)
print("wrote", args.out)
