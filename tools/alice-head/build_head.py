#!/usr/bin/env python3
"""Build a character's head pack from a set of posed portrait photos.

One identity, one pose and one camera come from the base photo. Every other
photo contributes only its expression - fitted on the same identity and pose,
masked to the region it should move - as a named morph. Textures are saved in
the exact frame the UVs are computed in, all cropped with the same box, so the
photo's detail lands on the features it came from and does not jump when the
mouth opens.

Usage:
  build_head.py --base solar/base-fit.npz --base-photo "Solar - (5).jpeg" \\
    --morph mouthOpen:solar/open-fit.npz --open-photo "Solar -.jpeg" \\
    --morph smile:solar/smile-fit.npz:lower \\
    --morph browsUp:solar/surprise-fit.npz:upper \\
    --out apps/web/public/hermes-head --prefix hermes-head

A --morph is NAME:FIT.npz[:REGION[:SCALE]], REGION one of full (default),
lower (mouth, cheeks, chin - fades out at the eye line) or upper (brows,
forehead - fades out at the nose). SCALE multiplies the fitted delta.

Needs the GNM prediction repo and its .venv (Python 3.12, JAX, llvm@21).
"""
import argparse
import json
import os
import pathlib
import sys

GNM_DIR = pathlib.Path(os.environ.get("GNM_DIR", "/Users/ioanganton/Desktop/alice/gnm"))
sys.path.insert(0, str(GNM_DIR))
os.environ.setdefault("DRJIT_LIBLLVM_PATH", "/opt/homebrew/opt/llvm@21/lib/libLLVM.dylib")
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

import numpy as np  # noqa: E402
from PIL import Image  # noqa: E402

import headpack  # noqa: E402
from gnm.prediction import gnm_loader  # noqa: E402
from gnm.shape import gnm_numpy  # noqa: E402

# The expression morphs the orb drives. Photo-derived ones replace the PCA
# component; the rest keep it so the face still blinks, frowns and shapes.
MORPHS: list[tuple[str, list[tuple[int, float]]]] = [
    ("mouthOpen", [(201, 1.0)]),
    ("mouthWide", [(216, 1.0)]),
    ("mouthSpread", [(206, 1.0)]),
    ("smile", [(200, 1.0)]),
    ("blink", [(0, -0.5), (100, -0.5)]),
    ("browsUp", [(0, 1.0), (100, 1.0)]),
    ("browDown", [(1, 1.0), (101, 1.0)]),
]

ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
ap.add_argument("--base", required=True, help="fit of the neutral, closed-mouth photo")
ap.add_argument("--base-photo", required=True)
ap.add_argument("--open-photo", help="open-mouth photo, saved as the speech texture")
ap.add_argument("--colored-backdrop", action="store_true",
                help="also key out a plain warm wall backdrop (no studio white)")
ap.add_argument("--morph", action="append", default=[], metavar="NAME:FIT[:REGION[:SCALE]]")
ap.add_argument("--out", required=True)
ap.add_argument("--prefix", required=True)
args = ap.parse_args()

OUT = pathlib.Path(args.out)
OUT.mkdir(parents=True, exist_ok=True)
PREFIX = args.prefix
PHOTO_PREFIX = PREFIX.split("-")[0]

gnm_np = gnm_loader.load_gnm_from_remote(
    gnm_numpy.GNM, version=gnm_numpy.GNMMajorVersion.V4, variant=gnm_numpy.GNMVariant.HEAD)
template = np.asarray(gnm_np.template_vertex_positions)
group_names = list(gnm_np.vertex_group_names)

base = np.load(args.base)
identity = base["identity"].astype(np.float32)
expression = base["expression"].astype(np.float32)
rotations = base["rotations"].astype(np.float32)
translation = base["translation"].astype(np.float32)
w2c = base["w2c"].astype(np.float64)
k3 = base["k3"].astype(np.float64)
width, height = int(base["width"]), int(base["height"])

# 1. Open the eyes: the fit matches the photo's relaxed lids, which reads
# asleep in 3D. Raise each upper lid to a natural aperture if it is below one.
eyeball = np.zeros(template.shape[0], dtype=bool)
for name in ("left_eye", "right_eye"):
    if name in group_names:
        eyeball |= np.asarray(gnm_np.vertex_groups[group_names.index(name)]) > 0.5
eye_center = template[eyeball].mean(axis=0)
near = (np.linalg.norm(template - eye_center, axis=1) < 0.09) & ~eyeball
upper_lid = near & (template[:, 1] > eye_center[1])
lower_lid = near & (template[:, 1] < eye_center[1])


def _aperture(expr: np.ndarray) -> float:
    verts = np.asarray(gnm_np(identity=identity, expression=expr))
    return float(verts[upper_lid][:, 1].mean() - verts[lower_lid][:, 1].mean())


eye_k = 0
for trial in (10, 25, 50, 100, 200):
    candidate = expression.copy()
    candidate[0] += trial
    candidate[100] += trial
    if _aperture(candidate) >= 0.011:
        eye_k = trial
        break
if eye_k:
    expression[0] += eye_k
    expression[100] += eye_k
print(f"eye open: k={eye_k} aperture={_aperture(expression):.4f}")

# 2. The head exactly as the fit posed it.
vertices = np.asarray(
    gnm_np(identity=identity, expression=expression, rotations=rotations, translation=translation),
    dtype=np.float32)
eye_world = vertices[eyeball].mean(axis=0).astype(np.float64)
triangles = np.asarray(gnm_np.triangles, dtype=np.uint32)
uvs = np.asarray(gnm_np.vertex_uvs)

hom = np.concatenate([vertices, np.ones((vertices.shape[0], 1))], axis=1)
camera_points = hom @ w2c[:3, :].T
pixels = camera_points[:, :3] @ k3.T
depth = pixels[:, 2]
safe = np.where(np.abs(depth) < 1e-6, 1e-6, depth)
uv = pixels[:, :2] / safe[:, None]
inside = (depth > 0) & (uv[:, 0] >= 0) & (uv[:, 0] < width) & (uv[:, 1] >= 0) & (uv[:, 1] < height)
px = np.clip(uv[:, 0].astype(int), 0, width - 1)
py = np.clip(uv[:, 1].astype(int), 0, height - 1)

photo_uv = np.zeros((vertices.shape[0], 2), dtype=np.float32)
photo_uv[:, 0] = np.clip(uv[:, 0] / width, 0.0, 1.0)
photo_uv[:, 1] = np.clip(1.0 - uv[:, 1] / height, 0.0, 1.0)

image = np.asarray(Image.open(args.base_photo).convert("RGB"))
assert image.shape[:2] == (height, width), f"base fit was made on {width}x{height}, photo is {image.shape[1]}x{image.shape[0]}"

# 3. Morph deltas in the same posed space.
basis = np.asarray(gnm_np.expression_basis, dtype=np.float32)


def _posed(expr: np.ndarray) -> np.ndarray:
    return np.asarray(gnm_np(identity=identity, expression=expr, rotations=rotations,
                            translation=translation), dtype=np.float32)


head_h = float(template[:, 1].max() - template[:, 1].min())
region_weight = {
    "full": np.ones(template.shape[0], dtype=np.float32),
    "lower": np.clip((eye_center[1] - template[:, 1]) / (0.09 * head_h), 0.0, 1.0),
    "upper": np.clip((template[:, 1] - eye_center[1]) / (0.06 * head_h), 0.0, 1.0),
}

photo_deltas: dict[str, np.ndarray] = {}
for spec in args.morph:
    parts = spec.split(":")
    name, fit_path = parts[0], parts[1]
    region = parts[2] if len(parts) > 2 and parts[2] else "full"
    scale = float(parts[3]) if len(parts) > 3 else 1.0
    fit = np.load(fit_path)
    delta = _posed(fit["expression"].astype(np.float32)) - vertices
    photo_deltas[name] = delta * region_weight[region][:, None] * scale
    print(f"morph {name}: from {pathlib.Path(fit_path).name} region={region} "
          f"scale={scale} max={np.linalg.norm(photo_deltas[name], axis=1).max():.4f}")
# The open-mouth UVs must project the mouth morph AS RENDERED (masked), or the
# eyes would sample the open photo's squint instead of staying put.
open_delta = photo_deltas.get("mouthOpen")
vertices_world = vertices.copy()

morph_names, morphs = [], []
for name, parts in MORPHS:
    morph_names.append(name)
    if name in photo_deltas:
        morphs.append(photo_deltas.pop(name))
        continue
    coeff = np.zeros(basis.shape[0], dtype=np.float32)
    for i, w in parts:
        coeff[i] += w
    morphs.append(_posed(expression + coeff) - vertices)
for name, delta in photo_deltas.items():  # morphs the orb doesn't know yet
    morph_names.append(name)
    morphs.append(delta)
morphs = np.stack(morphs)

# 4. Into the camera's own space (Y up, Z toward the viewer).
rot = w2c[:3, :3]
trans = w2c[:3, 3]
vertices = vertices @ rot.T + trans
vertices[:, 1] *= -1.0
vertices[:, 2] *= -1.0
morphs = morphs @ rot.T
morphs[:, :, 1] *= -1.0
morphs[:, :, 2] *= -1.0

# 5. Colours sampled from the base photo, eyeballs given their own.
colors = np.empty((vertices.shape[0], 3), dtype=np.float32)
SKIN = np.array([0.84, 0.63, 0.52], dtype=np.float32)
colors[:] = SKIN
colors[inside] = image[py[inside], px[inside]].astype(np.float32) / 255.0
EYEBALL = {"scleras": (0.94, 0.90, 0.86), "irises": (0.36, 0.51, 0.62), "pupils": (0.06, 0.06, 0.07)}
for region, tone in EYEBALL.items():
    if region in group_names:
        colors[np.asarray(gnm_np.vertex_groups[group_names.index(region)]) > 0.5] = tone
colors = np.clip(colors * 0.6 + SKIN * 0.4 + 0.10, 0.0, 1.0)

# 6. One texture box for every texture, and UVs that live in it.
box = headpack.square_box(uv[inside][:, 0], uv[inside][:, 1], width, height)
photo_uv = headpack.remap_uv(photo_uv, box, width, height)
print("texture box", box)

def clean_photo(path: str) -> Image.Image:
    im = headpack.crop(Image.open(path), box)
    im = headpack.fill_background(im)
    return headpack.fill_colored_background(im) if args.colored_backdrop else im


base_img = clean_photo(args.base_photo)
base_img.save(OUT / f"{PHOTO_PREFIX}-photo.jpg", quality=92)

raw_morphs = sorted({s.split(":")[0] for s in args.morph})
meta = {
    "vertexCount": int(vertices.shape[0]),
    "triangleCount": int(triangles.shape[0]),
    "morphNames": morph_names,
    "hasColors": True,
    "hasUV": True,
    "rawMorphs": raw_morphs,
    "textureBox": list(box),
}

# 7. Open-mouth texture and its own UVs, in the same box as the closed ones.
if args.open_photo and open_delta is not None:
    # Project the head as the open frame renders it: base pose plus the masked
    # mouth delta, through the base photo's own camera.
    v_open = (vertices_world + open_delta).astype(np.float64)
    hom_o = np.concatenate([v_open, np.ones((v_open.shape[0], 1))], axis=1)
    pix_o = (hom_o @ w2c[:3, :].T)[:, :3] @ k3.T
    d_o = np.where(np.abs(pix_o[:, 2]) < 1e-6, 1e-6, pix_o[:, 2])
    uv_open = np.stack([np.clip(pix_o[:, 0] / d_o / width, 0, 1),
                        np.clip(1.0 - pix_o[:, 1] / d_o / height, 0, 1)], axis=1).astype(np.float32)
    uv_open = headpack.remap_uv(uv_open, box, width, height).astype(np.float32)
    # Only the lower face comes from the open photo: her eyes stay the base
    # photo's - a laughing open shot would otherwise swap the eyes too.
    open_img = clean_photo(args.open_photo)
    by = box[1]
    eye_px = (np.append(eye_world, 1.0) @ w2c[:3, :].T)[:3] @ k3.T
    eye_y = eye_px[1] / max(abs(eye_px[2]), 1e-6) - by
    rows = np.arange(box[3], dtype=np.float32)
    feather = max(8.0, box[3] * 0.06)
    wgt = np.clip((rows - (eye_y + feather)) / (box[3] * 0.18), 0.0, 1.0)[:, None, None]
    blended = np.asarray(base_img, dtype=np.float32) * (1.0 - wgt) + np.asarray(open_img, dtype=np.float32) * wgt
    Image.fromarray(np.clip(blended, 0, 255).astype(np.uint8)).save(OUT / f"{PHOTO_PREFIX}-photo-open.jpg", quality=92)
    meta["hasOpenUV"] = True
else:
    uv_open = None
    meta["hasOpenUV"] = False

# 8. The binary the viewer reads.
payload = [vertices.astype("<f4").tobytes(), triangles.astype("<u4").tobytes(),
           morphs.astype("<f4").tobytes(), colors.astype("<f4").tobytes(),
           photo_uv.astype("<f4").tobytes()]
if uv_open is not None:
    payload.append(uv_open.tobytes())
(OUT / f"{PREFIX}.bin").write_bytes(b"".join(payload))
(OUT / f"{PREFIX}.json").write_text(json.dumps(meta))

# 9. A plain OBJ for other 3D tools.
with (OUT / f"{PREFIX}.obj").open("w") as f:
    f.write(f"# {PREFIX}: fitted GNM head\n")
    for x, y, z in vertices:
        f.write(f"v {x:.6f} {y:.6f} {z:.6f}\n")
    for u, w in uvs:
        f.write(f"vt {u:.6f} {w:.6f}\n")
    for a, b, c in triangles:
        f.write(f"f {a+1}/{a+1} {b+1}/{b+1} {c+1}/{c+1}\n")

print(f"Wrote {OUT}/{PREFIX}.{{obj,bin,json}} and {PHOTO_PREFIX}-photo*.jpg "
      f"({vertices.shape[0]} vertices, {triangles.shape[0]} triangles, {len(morph_names)} morphs)")
