from pathlib import Path
from typing import TypedDict

import bpy

HELPER_COLLECTION_PREFIX = "glTF_not_exported"


class Counts(TypedDict):
    triangles: int
    parts: int
    materials: int
    bones: int
    clips: int


def current() -> bpy.types.Scene:
    if bpy.context.scene is None:
        raise RuntimeError("Blender has no scene open")
    return bpy.context.scene


def update() -> None:
    if bpy.context.view_layer is None:
        raise RuntimeError("Blender has no view layer")
    bpy.context.view_layer.update()


def make_active(target: bpy.types.Object) -> None:
    if bpy.context.view_layer is None:
        raise RuntimeError("Blender has no view layer")
    bpy.context.view_layer.objects.active = target


def reset() -> None:
    bpy.ops.wm.read_factory_settings(use_empty=True)


def mesh_of(part: bpy.types.Object) -> bpy.types.Mesh:
    if not isinstance(part.data, bpy.types.Mesh):
        raise TypeError(f"{part.name} is not a mesh")
    return part.data


def mesh_objects() -> list[bpy.types.Object]:
    return sorted((o for o in current().objects if o.type == "MESH"), key=lambda o: o.name)


def join(parts: list[bpy.types.Object]) -> bpy.types.Object:
    bpy.ops.object.select_all(action="DESELECT")
    for part in parts:
        part.select_set(True)
    make_active(parts[0])
    if len(parts) > 1:
        bpy.ops.object.join()
    return parts[0]


def load_glb(path: Path) -> None:
    bpy.ops.import_scene.gltf(filepath=str(path))
    for helper in [
        o for o in current().objects if any(c.name.startswith(HELPER_COLLECTION_PREFIX) for c in o.users_collection)
    ]:
        bpy.data.objects.remove(helper)
    update()


def counts() -> Counts:
    parts = mesh_objects()
    triangles = 0
    materials: set[str] = set()
    for part in parts:
        mesh = mesh_of(part)
        mesh.calc_loop_triangles()
        triangles += len(mesh.loop_triangles)
        materials |= {slot.material.name for slot in part.material_slots if slot.material}
    armatures = [o.data for o in current().objects if isinstance(o.data, bpy.types.Armature)]
    return {
        "triangles": triangles,
        "parts": len(parts),
        "materials": len(materials),
        "bones": sum(len(armature.bones) for armature in armatures),
        "clips": len(bpy.data.actions),
    }


def measure(path: Path) -> Counts:
    reset()
    load_glb(path)
    return counts()


def export_glb(path: Path) -> None:
    bpy.ops.export_scene.gltf(
        filepath=str(path),
        export_format="GLB",
        export_apply=True,
        export_yup=True,
        export_cameras=False,
        export_lights=False,
        export_extras=False,
        export_animations=True,
        export_animation_mode="ACTIONS",
        export_skins=True,
        export_morph=False,
        export_materials="EXPORT",
    )
