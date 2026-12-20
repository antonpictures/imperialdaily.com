#!/usr/bin/env python3
"""Rebuild Alice's speech frame from the open-mouth fit.

Replaces the PCA `mouthOpen` morph with the real fitted difference between the
closed and open portraits, and appends the open photo's UVs so the renderer can
cross-fade its texture while she talks.

Usage:
  build_speech_frame.py CLOSED_FIT.npz OPEN_FIT.npz OPEN_PHOTO.png PACK_DIR
"""
import json
import os
import pathlib
import sys

GNM_DIR = pathlib.Path(os.environ.get("GNM_DIR", "/Users/ioanganton/Desktop/alice/gnm"))
sys.path.insert(0, str(GNM_DIR))
os.environ.setdefault("DRJIT_LIBLLVM_PATH", "/opt/homebrew/opt/llvm@21/lib/libLLVM.dylib")

import numpy as np  # noqa: E402
from PIL import Image  # noqa: E402
from gnm.prediction import gnm_loader  # noqa: E402
from gnm.shape import gnm_numpy  # noqa: E402

closed = np.load(sys.argv[1])
opened = np.load(sys.argv[2])
photo_open = sys.argv[3]
pack = pathlib.Path(sys.argv[4])
PREFIX = sys.argv[5] if len(sys.argv) > 5 else "alice-head"
PHOTO_PREFIX = PREFIX.split("-")[0]

gnm_np = gnm_loader.load_gnm_from_remote(
    gnm_numpy.GNM, version=gnm_numpy.GNMMajorVersion.V4, variant=gnm_numpy.GNMVariant.HEAD)

meta = json.loads((pack / f"{PREFIX}.json").read_text())
V = int(meta["vertexCount"]); T = int(meta["triangleCount"]); M = len(meta["morphNames"])
raw = (pack / f"{PREFIX}.bin").read_bytes()
off = 0
pos = np.frombuffer(raw, "<f4", V * 3, off).reshape(V, 3).copy(); off += V * 3 * 4
idx = np.frombuffer(raw, "<u4", T * 3, off).copy(); off += T * 3 * 4
morphs = np.frombuffer(raw, "<f4", M * V * 3, off).reshape(M, V, 3).copy(); off += M * V * 3 * 4
cols = np.frombuffer(raw, "<f4", V * 3, off).copy(); off += V * 3 * 4
uv = np.frombuffer(raw, "<f4", V * 2, off).reshape(V, 2).copy(); off += V * 2 * 4
extra = raw[off:]
assert len(extra) == 0, "bin already has trailing data?"

# 1. Closed pose (world) as the fit saw it, and the open expression on the
#    SAME identity and pose, so the difference is purely the expression.
id_c, expr_c = closed["identity"], closed["expression"]
rot_c, trans_c = closed["rotations"], closed["translation"]
v_closed = np.asarray(gnm_np(identity=id_c, expression=expr_c, rotations=rot_c, translation=trans_c), dtype=np.float32)
v_open_on_closed = np.asarray(gnm_np(identity=id_c, expression=opened["expression"], rotations=rot_c, translation=trans_c), dtype=np.float32)
delta = v_open_on_closed - v_closed

# Into the closed camera's space (the same rotate/flip export_mesh applies).
w2c_c = closed["w2c"].astype(np.float32)
rot = w2c_c[:3, :3]
delta_cam = delta @ rot.T
delta_cam[:, 1] *= -1.0
delta_cam[:, 2] *= -1.0

# Sanity: the transformed closed pose should match the shipped mesh (minus the
# eye-open edit it was exported with); just report the agreement.
v_closed_cam = v_closed @ rot.T + w2c_c[:3, 3]
v_closed_cam[:, 1] *= -1.0
v_closed_cam[:, 2] *= -1.0
err = np.linalg.norm(v_closed_cam - pos, axis=1)
print(f"closed pose vs shipped mesh: median err {np.median(err):.5f}, max {err.max():.5f}")

# 2. The open photo's own UVs. The two photos share framing (same normalized
#    pixel space), so a vertex's open-texture UV is where the morphed vertex
#    lands in the CLOSED camera: use the closed fit's camera on the open-pose
#    vertices (closed identity + open expression), keeping the exact frame
#    the mesh is drawn in. (The open fit's own identity/camera would drift.)
p_cam = (v_open_on_closed.astype(np.float64) @ w2c_c[:3, :3].astype(np.float64).T
         + w2c_c[:3, 3].astype(np.float64))
p_cam[:, 1] *= -1.0
p_cam[:, 2] *= -1.0
p_cv = p_cam * np.array([1.0, -1.0, -1.0])  # back to OpenCV camera axes for k3
k3_c = closed["k3"].astype(np.float64)
pix = p_cv @ k3_c.T
depth = np.where(np.abs(pix[:, 2]) < 1e-6, 1e-6, pix[:, 2])
W_c = float(closed["width"]); H_c = float(closed["height"])
uv_open = np.stack([np.clip(pix[:, 0] / depth / W_c, 0, 1),
                    np.clip(1.0 - pix[:, 1] / depth / H_c, 0, 1)], axis=1).astype(np.float32)
# The closed texture is a crop (export_mesh's textureBox); the open UVs are
# computed full-frame, so they must land in the same crop.
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import headpack  # noqa: E402

box = meta.get("textureBox")
if box:
    uv_open = headpack.remap_uv(uv_open, tuple(int(v) for v in box), int(W_c), int(H_c)).astype(np.float32)

# 3. Swap the mouthOpen morph for the fitted expression difference.
names = list(meta["morphNames"])
mi = names.index("mouthOpen")
print("old mouthOpen max disp", np.linalg.norm(morphs[mi], axis=1).max(),
      "-> new", np.linalg.norm(delta_cam, axis=1).max())
morphs[mi] = delta_cam

# 4. Write the pack: same layout + open UVs appended at the end.
out = b"".join([
    pos.astype("<f4").tobytes(), idx.astype("<u4").tobytes(),
    morphs.astype("<f4").tobytes(), cols.astype("<f4").tobytes(),
    uv.astype("<f4").tobytes(), uv_open.astype("<f4").tobytes(),
])
(pack / f"{PREFIX}.bin").write_bytes(out)
meta["hasOpenUV"] = True
(pack / f"{PREFIX}.json").write_text(json.dumps(meta))

im = Image.open(photo_open)
if im.mode == "RGBA":
    bg = Image.new("RGB", im.size, (0, 0, 0)); bg.paste(im, mask=im.split()[3]); im = bg
else:
    im = im.convert("RGB")
im.save(pack / f"{PHOTO_PREFIX}-photo-open.jpg", quality=88)
print("wrote", pack / f"{PREFIX}.bin", pack / f"{PREFIX}.json", f"and {PHOTO_PREFIX}-photo-open.jpg")
