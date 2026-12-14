from collections.abc import Mapping

import bpy
from mathutils import Vector

from .shapes import Point, other_side

HUMANOID = {
    "root": (None, (0, 0, 0), (0, 0, 0.1)),
    "hips": ("root", (0, 0, 0.5), (0, 0, 0.62)),
    "chest": ("hips", (0, 0, 0.62), (0, 0, 0.82)),
    "neck": ("chest", (0, 0, 0.82), (0, 0, 0.87)),
    "head": ("neck", (0, 0, 0.87), (0, 0, 1.0)),
    "shoulder.L": ("chest", (0.17, 0, 0.8), (0.23, 0, 0.6)),
    "elbow.L": ("shoulder.L", (0.23, 0, 0.6), (0.27, 0, 0.42)),
    "hand.L": ("elbow.L", (0.27, 0, 0.42), (0.28, 0, 0.35)),
    "thigh.L": ("hips", (0.09, 0, 0.5), (0.09, 0, 0.27)),
    "knee.L": ("thigh.L", (0.09, 0, 0.27), (0.09, 0, 0.05)),
    "foot.L": ("knee.L", (0.09, 0, 0.05), (0.09, -0.08, 0.0)),
}


def with_right_side(bones: Mapping[str, tuple]) -> dict[str, tuple]:
    mirrored = dict(bones)
    for name, (parent, head, tail) in bones.items():
        if name.endswith(".L"):
            mirrored[other_side(name)] = (other_side(parent), flipped(head), flipped(tail))
    return mirrored


def flipped(point: Point) -> tuple[float, float, float]:
    return (-point[0], point[1], point[2])


def humanoid_armature(height: float = 1.8, moved: Mapping[str, tuple[Point, Point]] | None = None):
    bones = {
        name: (parent, scaled(head, height), scaled(tail, height)) for name, (parent, head, tail) in HUMANOID.items()
    }
    for name, (head, tail) in (moved or {}).items():
        bones[name] = (bones[name][0], tuple(head), tuple(tail))
    return armature("rig", with_right_side(bones))


def scaled(point: Point, height: float) -> tuple[float, float, float]:
    return tuple(c * height for c in point)


def armature(name: str, bones: Mapping[str, tuple]) -> bpy.types.Object:
    rig = bpy.data.objects.new(name, bpy.data.armatures.new(name))
    bpy.context.scene.collection.objects.link(rig)
    bpy.context.view_layer.objects.active = rig
    bpy.ops.object.mode_set(mode="EDIT")
    for bone_name, (_, head, tail) in bones.items():
        bone = rig.data.edit_bones.new(bone_name)
        bone.head, bone.tail = head, tail
        forward = Vector((0, -1, 0)) if abs((bone.tail - bone.head).normalized().y) < 0.7 else Vector((0, 0, 1))
        bone.align_roll(forward)
    for bone_name, (parent, _, _) in bones.items():
        if parent:
            rig.data.edit_bones[bone_name].parent = rig.data.edit_bones[parent]
    bpy.ops.object.mode_set(mode="OBJECT")
    for pose_bone in rig.pose.bones:
        pose_bone.rotation_mode = "XYZ"
    return rig


def bind(obj: bpy.types.Object, rig: bpy.types.Object, bone: str) -> bpy.types.Object:
    if bone not in rig.data.bones:
        raise KeyError(f"{rig.name} has no bone {bone!r}; bones: {', '.join(rig.data.bones.keys())}")
    obj.vertex_groups.clear()
    obj.vertex_groups.new(name=bone).add(range(len(obj.data.vertices)), 1.0, "REPLACE")
    obj.modifiers.clear()
    obj.modifiers.new("rig", "ARMATURE").object = rig
    obj.parent = rig
    return obj
