import math
from dataclasses import dataclass
from typing import Literal

import bmesh
import bpy
from mathutils import Euler, Vector

from . import scene

type Point = tuple[float, float, float]
type Pose = Literal["A", "T"]

ARM_DIRECTION: dict[Pose, Point] = {"A": (math.sqrt(0.5), 0.0, -math.sqrt(0.5)), "T": (1.0, 0.0, 0.0)}
CLIP_FRAMES = 25


@dataclass(frozen=True)
class Bone:
    name: str
    head: Point
    tail: Point
    parent: str | None
    radius: float


def _along(start: Point, direction: Point, length: float) -> Point:
    return (start[0] + direction[0] * length, start[1] + direction[1] * length, start[2] + direction[2] * length)


def humanoid(pose: Pose) -> list[Bone]:
    bones = [
        Bone("hips", (0, 0, 0.50), (0, 0, 0.58), None, 0.09),
        Bone("spine", (0, 0, 0.58), (0, 0, 0.70), "hips", 0.09),
        Bone("chest", (0, 0, 0.70), (0, 0, 0.80), "spine", 0.10),
        Bone("neck", (0, 0, 0.80), (0, 0, 0.86), "chest", 0.04),
        Bone("head", (0, 0, 0.86), (0, 0, 1.0), "neck", 0.07),
    ]
    for side, sign in (("L", 1.0), ("R", -1.0)):
        direction = (sign * ARM_DIRECTION[pose][0], 0.0, ARM_DIRECTION[pose][2])
        shoulder: Point = (sign * 0.10, 0, 0.80)
        elbow = _along(shoulder, direction, 0.17)
        wrist = _along(elbow, direction, 0.15)
        hip: Point = (sign * 0.06, 0, 0.50)
        knee: Point = (sign * 0.06, 0, 0.27)
        ankle: Point = (sign * 0.06, 0, 0.05)
        bones += [
            Bone(f"upper_arm.{side}", shoulder, elbow, "chest", 0.035),
            Bone(f"forearm.{side}", elbow, wrist, f"upper_arm.{side}", 0.03),
            Bone(f"hand.{side}", wrist, _along(wrist, direction, 0.06), f"forearm.{side}", 0.025),
            Bone(f"thigh.{side}", hip, knee, "hips", 0.045),
            Bone(f"shin.{side}", knee, ankle, f"thigh.{side}", 0.04),
            Bone(f"foot.{side}", ankle, (sign * 0.06, -0.08, 0.0), f"shin.{side}", 0.03),
        ]
    return bones


def mount() -> list[Bone]:
    bones = [
        Bone("pelvis", (0, 0.45, 0.6), (0, 0, 0.6), None, 0.16),
        Bone("chest", (0, 0, 0.6), (0, -0.4, 0.65), "pelvis", 0.16),
        Bone("neck", (0, -0.4, 0.65), (0, -0.45, 0.85), "chest", 0.06),
        Bone("head", (0, -0.45, 0.85), (0, -0.5, 1.0), "neck", 0.08),
        Bone("tail", (0, 0.45, 0.6), (0, 0.5, 0.4), "pelvis", 0.03),
    ]
    for side, sign in (("L", 1.0), ("R", -1.0)):
        for end, y, parent in (("front", -0.35, "chest"), ("hind", 0.35, "pelvis")):
            bones += [
                Bone(f"{end}_upper_leg.{side}", (sign * 0.3, y, 0.6), (sign * 0.3, y, 0.3), parent, 0.06),
                Bone(
                    f"{end}_lower_leg.{side}",
                    (sign * 0.3, y, 0.3),
                    (sign * 0.3, y, 0.0),
                    f"{end}_upper_leg.{side}",
                    0.05,
                ),
            ]
    return bones


def _fitted(point: Point, origin: Vector, scale: Vector) -> Vector:
    return origin + Vector((point[0] * scale.x, point[1] * scale.y, point[2] * scale.z))


def armature(name: str, bones: list[Bone], origin: Vector, scale: Vector) -> bpy.types.Object:
    data = bpy.data.armatures.new(name)
    rig = bpy.data.objects.new(name, data)
    scene.current().collection.objects.link(rig)
    scene.make_active(rig)
    bpy.ops.object.mode_set(mode="EDIT")
    for bone in bones:
        edit = data.edit_bones.new(bone.name)
        edit.head = _fitted(bone.head, origin, scale)
        edit.tail = _fitted(bone.tail, origin, scale)
        if bone.parent:
            edit.parent = data.edit_bones[bone.parent]
    bpy.ops.object.mode_set(mode="OBJECT")
    return rig


def body(name: str, bones: list[Bone], origin: Vector, scale: Vector, girth: float = 1.0) -> bpy.types.Object:
    soup = bmesh.new()
    joints: dict[Point, bmesh.types.BMVert] = {}
    radii: dict[Point, float] = {}

    def joint(point: Point, radius: float) -> bmesh.types.BMVert:
        if point not in joints:
            at = _fitted(point, origin, scale)
            joints[point] = soup.verts.new((at.x, at.y, at.z))
        radii[point] = max(radii.get(point, 0.0), radius)
        return joints[point]

    def edge(start: bmesh.types.BMVert, end: bmesh.types.BMVert) -> None:
        if soup.edges.get((start, end)) is None:
            soup.edges.new((start, end))

    tails = {bone.name: bone.tail for bone in bones}
    for bone in bones:
        head = joint(bone.head, bone.radius)
        if bone.parent and tails[bone.parent] != bone.head:
            edge(joint(tails[bone.parent], bone.radius), head)
        edge(head, joint(bone.tail, bone.radius))
    mesh = bpy.data.meshes.new(name)
    soup.to_mesh(mesh)
    soup.free()
    part = bpy.data.objects.new(name, mesh)
    scene.current().collection.objects.link(part)
    part.modifiers.new("skin", "SKIN")
    size = (scale.x + scale.y + scale.z) / 3
    for vertex, point in zip(mesh.skin_vertices[0].data, joints, strict=True):
        vertex.radius = (radii[point] * size * girth, radii[point] * size * girth)  # type: ignore[assignment]
    mesh.skin_vertices[0].data[0].use_root = True
    scene.make_active(part)
    bpy.ops.object.modifier_apply(modifier="skin")
    return part


def _key(rig: bpy.types.Object, frame: int, rotations: dict[str, Point]) -> None:
    pose = rig.pose
    assert pose is not None
    for bone, degrees in rotations.items():
        pose_bone = pose.bones[bone]
        pose_bone.rotation_mode = "XYZ"
        pose_bone.rotation_euler = Euler(tuple(math.radians(d) for d in degrees))
        pose_bone.keyframe_insert("rotation_euler", frame=frame)


def _swing(step: float) -> dict[str, Point]:
    return {
        "thigh.L": (25 * step, 0, 0),
        "thigh.R": (-25 * step, 0, 0),
        "shin.L": (-20 * max(step, 0), 0, 0),
        "shin.R": (20 * min(step, 0), 0, 0),
        "upper_arm.L": (-15 * step, 0, 0),
        "upper_arm.R": (15 * step, 0, 0),
    }


def _breathe(step: float) -> dict[str, Point]:
    return {"spine": (3 * step, 0, 0), "chest": (2 * step, 0, 0), "head": (0, 0, 5 * step)}


SHARED_CLIPS = {"walk": _swing, "idle": _breathe}


def add_shared_clips(rig: bpy.types.Object) -> list[str]:
    animation = rig.animation_data_create()
    assert animation is not None
    for name, motion in SHARED_CLIPS.items():
        action = bpy.data.actions.new(name)
        animation.action = action
        for frame, step in ((1, 0.0), (7, 1.0), (13, 0.0), (19, -1.0), (CLIP_FRAMES, 0.0)):
            _key(rig, frame, motion(step))
        animation.action = None
        track = animation.nla_tracks.new()
        track.name = name
        track.strips.new(name, 1, action)
        track.mute = True
    pose = rig.pose
    assert pose is not None
    for pose_bone in pose.bones:
        pose_bone.rotation_euler = Euler((0, 0, 0))
    return list(SHARED_CLIPS)
