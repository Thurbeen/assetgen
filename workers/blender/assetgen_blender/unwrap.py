import math
from typing import Final

import bpy

from . import scene
from .jobs import JobFolder, Metrics, OperationFailure

UNWRAPPED_FILE = "unwrapped.glb"
METHOD: Final = "MINIMUM_STRETCH"
ISLAND_ANGLE_LIMIT = math.radians(66)
DEFAULT_MARGIN = 0.004


def unwrap(parts: list[bpy.types.Object], margin: float) -> None:
    bpy.ops.object.select_all(action="DESELECT")
    for part in parts:
        part.select_set(True)
    scene.make_active(parts[0])
    bpy.ops.object.mode_set(mode="EDIT")
    bpy.ops.mesh.select_all(action="SELECT")
    bpy.ops.uv.smart_project(angle_limit=ISLAND_ANGLE_LIMIT, island_margin=margin)
    bpy.ops.uv.seams_from_islands()
    bpy.ops.uv.unwrap(method=METHOD, margin=margin)
    bpy.ops.uv.pack_islands(margin=margin)
    bpy.ops.object.mode_set(mode="OBJECT")


def run(job: JobFolder) -> Metrics:
    name, model = job.only_input(".glb", "model")
    margin = job.number("margin", DEFAULT_MARGIN)
    scene.reset()
    scene.load_glb(model)
    parts = scene.mesh_objects()
    if not parts:
        raise OperationFailure(f"{name} holds no mesh")
    before = scene.counts()
    unwrap(parts, margin)
    scene.export_glb(job.out / UNWRAPPED_FILE)
    after = scene.measure(job.out / UNWRAPPED_FILE)
    if after != before:
        raise OperationFailure(f"the unwrap changed the counts of {name}: {before} became {after}")
    return {"model": name, "method": METHOD, "margin": margin, "before": before, "after": after}
