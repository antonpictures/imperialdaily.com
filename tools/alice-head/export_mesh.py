#!/usr/bin/env python3
"""Exports Alice's fitted GNM head for the /alice-head web viewer.

Runs the same single-image fit pipeline as fit_gnm_to_image.py, then writes:
  alice-head.obj   - base mesh with UVs (for Blender/Unreal/ComfyUI)
  alice-head.bin   - float32 positions, uint32 indices, float32 morph deltas
  alice-head.json  - counts + morph target names, for the viewer

Morph targets are lower-face GNM expression PCA components chosen by their
effect on the jaw/teeth/lips: mouth open, wide, spread and close.
"""
import json
import os
import pathlib
import sys

GNM_DIR = pathlib.Path(os.environ.get("GNM_DIR", "/Users/ioanganton/Desktop/alice/gnm"))
sys.path.insert(0, str(GNM_DIR))
os.environ.setdefault("DRJIT_LIBLLVM_PATH", "/opt/homebrew/opt/llvm@21/lib/libLLVM.dylib")

import numpy as np  # noqa: E402

from gnm.prediction import gnm_loader  # noqa: E402
from gnm.prediction.fitter import collection as collection_module  # noqa: E402
from gnm.prediction.fitter import first_order_fitter  # noqa: E402
from gnm.prediction.fitter import forward  # noqa: E402
from gnm.prediction.fitter import parameters as parameters_module  # noqa: E402
from gnm.prediction.fitter import sample_data_loader  # noqa: E402
from gnm.prediction.fitter.losses import face_losses  # noqa: E402
from gnm.prediction.fitter.processors import box as box_processor  # noqa: E402
from gnm.prediction.fitter.processors import gmr as gmr_processor  # noqa: E402
from gnm.prediction.fitter.processors import intrinsics  # noqa: E402
from gnm.prediction.fitter.processors import landmark_weights  # noqa: E402
from gnm.prediction.fitter.processors import landmarks as landmarks_processor  # noqa: E402
from gnm.prediction.fitter.processors import pipeline as pipeline_module  # noqa: E402
from gnm.prediction.fitter.processors import pnp_initializer  # noqa: E402
from gnm.prediction.fitter.scenarios import collection_builder  # noqa: E402
from gnm.prediction.fitter.scenarios import presets as presets_mod  # noqa: E402
from gnm.prediction.fitter.scenarios import scenario  # noqa: E402
from gnm.prediction.fitter import routing, parameter_container  # noqa: E402
from gnm.prediction.fitter.visualization import gnm_mesh  # noqa: E402
from gnm.prediction.models import catalog  # noqa: E402
from gnm.prediction.predictors import landmarks, gmr  # noqa: E402
from gnm.prediction.predictors.detectors import iterative_detector  # noqa: E402
from gnm.shape import gnm_jax, gnm_numpy  # noqa: E402

INPUT = pathlib.Path(sys.argv[1])
OUT_DIR = pathlib.Path(sys.argv[2])
PREFIX = sys.argv[3] if len(sys.argv) > 3 else "alice-head"
PHOTO_PREFIX = PREFIX.split("-")[0]
OUT_DIR.mkdir(parents=True, exist_ok=True)

# The expression morph targets: GNM PCA components, named by what they do
# (measured on the template: brow/lip/teeth movement). Combined entries sum
# weighted components (a blink is the inverse of the eye-open pair).
MORPHS: list[tuple[str, list[tuple[int, float]]]] = [
    ("mouthOpen", [(201, 1.0)]),
    ("mouthWide", [(216, 1.0)]),
    ("mouthSpread", [(206, 1.0)]),
    ("smile", [(200, 1.0)]),
    ("blink", [(0, -0.5), (100, -0.5)]),
    ("browsUp", [(0, 1.0), (100, 1.0)]),
    ("browDown", [(1, 1.0), (101, 1.0)]),
]

# 1. Load image.
sample = sample_data_loader.load_sample(str(INPUT))

# 2. Load GLR, GMR, and GNM Head models.
landmark_model = landmarks.LandmarkModel.from_remote(
    version=gnm_numpy.GNMMajorVersion.V4,
    variant=gnm_numpy.GNMVariant.HEAD,
    preset=catalog.LandmarkModelPreset("vit_large"),
)
gmr_model = gmr.GMRModel.from_remote(
    version=gnm_numpy.GNMMajorVersion.V4,
    variant=gnm_numpy.GNMVariant.HEAD,
    preset=catalog.GMRModelPreset("vit_large"),
    signature="inference_with_camera_to_image",
)
gnm_np = gnm_loader.load_gnm_from_remote(
    gnm_numpy.GNM, version=gnm_numpy.GNMMajorVersion.V4, variant=gnm_numpy.GNMVariant.HEAD
)
gnm_jnp = gnm_jax.GNM.from_gnm(gnm_np)

# 3. Same single-image fitting pipeline as the example.
detector = iterative_detector.IterativeDetector(model=landmark_model)
builder = collection_builder.CollectionBuilder.from_scenario(
    scenario.Scenario.SINGLE_PERSON_IMAGE,
    gnm_np=gnm_np,
    image_processor=sample.image_processor,
)
fitter = first_order_fitter.FirstOrderFitter(
    stages=presets_mod.single_image_preset(),
    forward_fn=lambda parameters, collection: forward.landmark_fitting_forward(
        gnm_jnp=gnm_jnp, parameters=parameters, collection=collection
    ),
    losses=face_losses.build_face_loss(gnm_np=gnm_np),
    verbose=False,
)
pipeline = pipeline_module.ProcessorPipeline(
    processors=(
        builder.processors[0],
        box_processor.IndependentImageBoxProcessor(detector=detector),
        landmarks_processor.DenseLandmarksProcessor(model=landmark_model, refinement_steps=0),
        *builder.processors[1:],
        landmark_weights.OutOfFrameWeightsProcessor(),
        intrinsics.IntrinsicsFromImageSizeProcessor(),
        gmr_processor.GMRProcessor(model=gmr_model, gnm_np=gnm_np),
        pnp_initializer.GNMPnPInitializer(gnm_np=gnm_np),
        fitter,
    )
)
_, fitted_parameters = pipeline.process(
    collection_module.Collection(), parameters_module.FittingParameters()
)


# 4. Resolve the fitted GNM parameters into plain arrays.
def _key(name):
    return routing.Key(
        f"parameters.gnm.{name}",
        access=routing.Access.READ,
        payload_type=parameter_container.Parameter,
        optional=True,
    )


gnm_parameters = gnm_mesh._resolve_gnm_parameters(  # pylint: disable=protected-access
    parameters=fitted_parameters,
    gnm_np=gnm_np,
    identity_key=_key("identity"),
    expression_key=_key("expression"),
    rotations_key=_key("rotations"),
    translation_key=_key("translation"),
)
identity = np.asarray(gnm_parameters.identity[0].value).reshape(-1)
expression = np.array(gnm_parameters.expression[0].value).reshape(-1)

# 4b. Open the eyes. The fit matches the photo's relaxed lids, which reads
# asleep in 3D. Left/right eye-region component 0 raises each upper lid; take
# the smallest coefficient that gives a natural aperture.
template = np.asarray(gnm_np.template_vertex_positions)
group_names = list(gnm_np.vertex_group_names)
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

# 5. The head exactly as the fit posed it: the same vertices the fitted camera
# saw, so the photo's UVs (and colours) land on the right features.
rotations = np.asarray(gnm_parameters.rotations[0].value).reshape(gnm_np.num_joints, 3)
translation = np.asarray(gnm_parameters.translation[0].value).reshape(3)
vertices = np.asarray(
    gnm_np(identity=identity, expression=expression, rotations=rotations, translation=translation),
    dtype=np.float32,
)
triangles = np.asarray(gnm_np.triangles, dtype=np.uint32)
uvs = np.asarray(gnm_np.vertex_uvs)
from gnm.prediction.fitter import camera as camera_module, pending  # noqa: E402

cam_key = routing.Key("parameters.camera", access=routing.Access.READ, payload_type=camera_module.Camera, optional=True)
cam = pending.require(
    fitted_parameters.get_by_path(gnm_mesh.base.validate_key_root(cam_key, "parameters")),
    str(cam_key), camera_module.Camera,
)
world_to_camera, camera_matrix = cam.get_opencv_matrices()
w2c = np.asarray(world_to_camera)
while w2c.ndim > 2:
    w2c = w2c[0]
k3 = np.asarray(camera_matrix)
while k3.ndim > 2:
    k3 = k3[0]
k3 = k3[:3, :3]

image = np.asarray(sample.images)  # (H, W, 3) uint8
height, width = image.shape[:2]
# The exported vertices are the posed ones, the same the camera projects.
hom = np.concatenate([vertices, np.ones((vertices.shape[0], 1))], axis=1)
camera_points = hom @ w2c.T
pixels = (camera_points[:, :3] @ k3.T)
depth = pixels[:, 2]
safe = np.where(np.abs(depth) < 1e-6, 1e-6, depth)
uv = pixels[:, :2] / safe[:, None]
inside = (depth > 0) & (uv[:, 0] >= 0) & (uv[:, 0] < width) & (uv[:, 1] >= 0) & (uv[:, 1] < height)
px = np.clip(uv[:, 0].astype(int), 0, width - 1)
py = np.clip(uv[:, 1].astype(int), 0, height - 1)
# Per-vertex photo UVs: the same projection that sampled the vertex colours,
# so a real texture can carry her photo's detail onto the mesh.
photo_uv = np.zeros((vertices.shape[0], 2), dtype=np.float32)
photo_uv[:, 0] = np.clip(uv[:, 0] / width, 0.0, 1.0)
photo_uv[:, 1] = np.clip(1.0 - uv[:, 1] / height, 0.0, 1.0)

colors = np.empty((vertices.shape[0], 3), dtype=np.float32)
SKIN = np.array([0.84, 0.63, 0.52], dtype=np.float32)  # out of frame / behind the camera
colors[:] = SKIN
colors[inside] = image[py[inside], px[inside]].astype(np.float32) / 255.0
# The eyeballs sit behind closed lids in the photo, so their samples are lashes
# and shadow: give them their own colours instead.
EYEBALL = {"scleras": (0.94, 0.90, 0.86), "irises": (0.36, 0.51, 0.62), "pupils": (0.06, 0.06, 0.07)}
for region, tone in EYEBALL.items():
    if region in group_names:
        colors[np.asarray(gnm_np.vertex_groups[group_names.index(region)]) > 0.5] = tone
# Lift the sampled colours out of shadow so the skin reads, not just the lips.
colors = np.clip(colors * 0.6 + np.array([0.84, 0.63, 0.52], dtype=np.float32) * 0.4 + 0.10, 0.0, 1.0)

# The face's spot in the photo, for a portrait crop of Alice herself.
face = uv[inside]
face_box = tuple(int(round(x)) for x in (
    np.percentile(face[:, 0], 2), np.percentile(face[:, 1], 2),
    np.percentile(face[:, 0], 98), np.percentile(face[:, 1], 98),
)) if len(face) else None

# Morph deltas in the SAME posed space: apply the expression change, pose it,
# and subtract the posed base. Linear in the vertices, so expressions stay exact.
basis = np.asarray(gnm_np.expression_basis, dtype=np.float32)
morph_names, morphs = [], []
for name, parts in MORPHS:
    coeff = np.zeros(basis.shape[0], dtype=np.float32)
    for i, w in parts:
        coeff[i] += w
    posed = np.asarray(
        gnm_np(identity=identity, expression=expression + coeff, rotations=rotations, translation=translation),
        dtype=np.float32,
    )
    morph_names.append(name)
    morphs.append(posed - vertices)
morphs = np.stack(morphs)  # (M, V, 3)

# 5c. Into the camera's own space: the head exactly as the photo sees it,
# then flipped to the viewer's Y-up, Z-toward-camera convention. The UVs above
# were computed before this on purpose: they are the photo's pixel coords.
rot = w2c[:3, :3]
trans = w2c[:3, 3]
vertices = vertices @ rot.T + trans
vertices[:, 1] *= -1.0
vertices[:, 2] *= -1.0
morphs = morphs @ rot.T
morphs[:, :, 1] *= -1.0
morphs[:, :, 2] *= -1.0

# 6. Write the binary the viewer reads.
with (OUT_DIR / f"{PREFIX}.bin").open("wb") as f:
    f.write(vertices.tobytes())
    f.write(triangles.tobytes())
    f.write(morphs.tobytes())
    f.write(colors.tobytes())
    f.write(photo_uv.tobytes())
(OUT_DIR / f"{PREFIX}.json").write_text(json.dumps({
    "vertexCount": int(vertices.shape[0]),
    "triangleCount": int(triangles.shape[0]),
    "morphNames": morph_names,
    "hasColors": True,
    "hasUV": True,
}))

# 6b. Alice's own portrait: the face's box in the photo, a square around it.
if face_box:
    from PIL import Image  # noqa: E402
    x0, y0, x1, y1 = face_box
    cx, cy = (x0 + x1) // 2, (y0 + y1) // 2
    half = int(max(x1 - x0, y1 - y0) * 0.75)
    box = (max(0, cx - half), max(0, cy - half), min(width, cx + half), min(height, cy + half))
    Image.fromarray(image).crop(box).resize((512, 512)).save(OUT_DIR / f"{PHOTO_PREFIX}-photo.jpg", quality=88)
    print("portrait box", box)

# 7. Write a plain OBJ (base mesh + UVs) for other 3D tools.
with (OUT_DIR / f"{PREFIX}.obj").open("w") as f:
    f.write("# Alice's fitted GNM head\n")
    for x, y, z in vertices:
        f.write(f"v {x:.6f} {y:.6f} {z:.6f}\n")
    for u, w in uvs:
        f.write(f"vt {u:.6f} {w:.6f}\n")
    for a, b, c in triangles:
        f.write(f"f {a+1}/{a+1} {b+1}/{b+1} {c+1}/{c+1}\n")

print(f"Wrote {OUT_DIR}/{PREFIX}.{{obj,bin,json}} "
      f"({vertices.shape[0]} vertices, {triangles.shape[0]} triangles, {len(morph_names)} morphs)")
