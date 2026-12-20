#!/usr/bin/env python3
"""Fit one portrait with the GNM head pipeline and save the raw parameters."""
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
from gnm.prediction.fitter import routing  # noqa: E402
from gnm.prediction.fitter import parameter_container  # noqa: E402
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
from gnm.prediction.fitter.visualization import base as visualization_base  # noqa: E402
from gnm.prediction.models import catalog  # noqa: E402
from gnm.prediction.predictors import landmarks, gmr  # noqa: E402
from gnm.prediction.predictors.detectors import iterative_detector  # noqa: E402
from gnm.shape import gnm_jax, gnm_numpy  # noqa: E402

INPUT = pathlib.Path(sys.argv[1])
OUT = pathlib.Path(sys.argv[2])

sample = sample_data_loader.load_sample(str(INPUT))
landmark_model = landmarks.LandmarkModel.from_remote(
    version=gnm_numpy.GNMMajorVersion.V4, variant=gnm_numpy.GNMVariant.HEAD, preset=catalog.LandmarkModelPreset("vit_large"))
gmr_model = gmr.GMRModel.from_remote(
    version=gnm_numpy.GNMMajorVersion.V4, variant=gnm_numpy.GNMVariant.HEAD,
    preset=catalog.GMRModelPreset("vit_large"), signature="inference_with_camera_to_image")
gnm_np = gnm_loader.load_gnm_from_remote(gnm_numpy.GNM, version=gnm_numpy.GNMMajorVersion.V4, variant=gnm_numpy.GNMVariant.HEAD)
gnm_jnp = gnm_jax.GNM.from_gnm(gnm_np)

detector = iterative_detector.IterativeDetector(model=landmark_model)
builder = collection_builder.CollectionBuilder.from_scenario(
    scenario.Scenario.SINGLE_PERSON_IMAGE, gnm_np=gnm_np, image_processor=sample.image_processor)
fitter = first_order_fitter.FirstOrderFitter(
    stages=presets_mod.single_image_preset(),
    forward_fn=lambda parameters, collection: forward.landmark_fitting_forward(
        gnm_jnp=gnm_jnp, parameters=parameters, collection=collection),
    losses=face_losses.build_face_loss(gnm_np=gnm_np), verbose=False)
pipeline = pipeline_module.ProcessorPipeline(processors=(
    builder.processors[0],
    box_processor.IndependentImageBoxProcessor(detector=detector),
    landmarks_processor.DenseLandmarksProcessor(model=landmark_model, refinement_steps=0),
    *builder.processors[1:],
    landmark_weights.OutOfFrameWeightsProcessor(),
    intrinsics.IntrinsicsFromImageSizeProcessor(),
    gmr_processor.GMRProcessor(model=gmr_model, gnm_np=gnm_np),
    pnp_initializer.GNMPnPInitializer(gnm_np=gnm_np),
    fitter,
))
_, fitted_parameters = pipeline.process(collection_module.Collection(), parameters_module.FittingParameters())


def _key(name):
    return routing.Key(f"parameters.gnm.{name}", access=routing.Access.READ,
                       payload_type=parameter_container.Parameter, optional=True)


def _resolve_gnm_parameters(parameters, gnm_np, identity_key, expression_key, rotations_key, translation_key):
    """Individual GNM parameter keys -> a GNMParameters container.

    Same as the solver's mesh visualiser helper, without importing that
    module: it pulls in Mitsuba/Dr.Jit, whose Metal init aborts on some
    Apple GPUs and has nothing to do with fitting.
    """
    import jax.numpy as jnp
    from gnm.prediction.fitter import pending

    def take(key, dims, semantic_rank):
        if key is None:
            return parameter_container.Parameter.create(
                jnp.zeros(dims, dtype=jnp.float32),
                sharing=parameter_container.ParameterSharing.GLOBAL,
                semantic_rank=semantic_rank,
            )
        subpath = visualization_base.validate_key_root(key, "parameters")
        return pending.require(parameters.get_by_path(subpath), str(key), parameter_container.Parameter)

    return parameters_module.GNMParameters.create(
        identity=take(identity_key, (1, 1, 1, gnm_np.identity_dim), 1),
        expression=take(expression_key, (1, 1, 1, gnm_np.expression_dim), 1),
        rotations=take(rotations_key, (1, 1, 1, gnm_np.num_joints, 3), 2),
        translation=take(translation_key, (1, 1, 1, 3), 1),
    )


gnm_parameters = _resolve_gnm_parameters(
    parameters=fitted_parameters, gnm_np=gnm_np,
    identity_key=_key("identity"), expression_key=_key("expression"),
    rotations_key=_key("rotations"), translation_key=_key("translation"))
identity = np.asarray(gnm_parameters.identity[0].value).reshape(-1).astype(np.float32)
expression = np.array(gnm_parameters.expression[0].value).reshape(-1).astype(np.float32)
rotations = np.asarray(gnm_parameters.rotations[0].value).reshape(gnm_np.num_joints, 3).astype(np.float32)
translation = np.asarray(gnm_parameters.translation[0].value).reshape(3).astype(np.float32)

from gnm.prediction.fitter import camera as camera_module, pending  # noqa: E402

cam_key = routing.Key("parameters.camera", access=routing.Access.READ, payload_type=camera_module.Camera, optional=True)
cam = pending.require(
    fitted_parameters.get_by_path(visualization_base.validate_key_root(cam_key, "parameters")),
    str(cam_key), camera_module.Camera)
world_to_camera, camera_matrix = cam.get_opencv_matrices()
w2c = np.asarray(world_to_camera)
while w2c.ndim > 2:
    w2c = w2c[0]
k3 = np.asarray(camera_matrix)
while k3.ndim > 2:
    k3 = k3[0]
height, width = sample.images.shape[:2]

np.savez(OUT, identity=identity, expression=expression, rotations=rotations, translation=translation,
         w2c=w2c[:3, :], k3=k3[:3, :3], width=width, height=height)
print(f"Saved {OUT} (expr {expression.shape})", flush=True)
