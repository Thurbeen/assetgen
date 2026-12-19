import os
from pathlib import Path

import bmesh
import bpy
from mathutils import Matrix


def boxes(name: str, second_box_size: float, second_box_at: tuple[float, float, float]) -> None:
    soup = bmesh.new()
    bmesh.ops.create_cube(soup, size=1.0)
    bmesh.ops.create_cube(soup, size=second_box_size, matrix=Matrix.Translation(second_box_at))
    mesh = bpy.data.meshes.new(name)
    soup.to_mesh(mesh)
    soup.free()
    bpy.data.scenes[0].collection.objects.link(bpy.data.objects.new(name, mesh))


boxes("knot", 1.0, (0.5, 0.5, 0.5))
boxes("stack", 0.5, (0.0, 0.0, 0.75))
bpy.ops.export_scene.gltf(filepath=str(Path(os.environ["ASSETSMITH_MODEL_OUT"]) / "knot.glb"), export_format="GLB")
