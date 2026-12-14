"""Keyed clips for an armature.

`turns` maps a bone to `(frame, (x, y, z))` keys in degrees around the bone's own axes: with the
rest pose built by `humanoid_armature`, a positive x tilts the bone's tip forward (toward the face),
y twists it along its length and z swings it sideways. `moves` maps a bone to `(frame, (x, y, z))`
offsets in metres along the same axes; y runs along the bone, so a positive y on the hips lifts the body.
"""

from collections.abc import Mapping, Sequence
from math import radians

import bpy

Keys = Mapping[str, Sequence[tuple[float, Sequence[float]]]]


def clip(rig: bpy.types.Object, name: str, frames: int, turns: Keys, moves: Keys | None = None) -> bpy.types.Action:
    animation = rig.animation_data or rig.animation_data_create()
    action = bpy.data.actions.new(name)
    animation.action = action
    for bone, keys in turns.items():
        pose_bone = rig.pose.bones[bone]
        for frame, angles in keys:
            pose_bone.rotation_euler = [radians(a) for a in angles]
            pose_bone.keyframe_insert("rotation_euler", frame=frame, group=bone)
    for bone, keys in (moves or {}).items():
        pose_bone = rig.pose.bones[bone]
        for frame, offset in keys:
            pose_bone.location = offset
            pose_bone.keyframe_insert("location", frame=frame, group=bone)
    action.use_frame_range = True
    action.frame_range = (0, frames)
    animation.action = None
    track = animation.nla_tracks.new()
    track.name = name
    track.strips.new(name, 0, action)
    rest(rig)
    return action


def rest(rig: bpy.types.Object) -> None:
    for pose_bone in rig.pose.bones:
        pose_bone.location = (0, 0, 0)
        pose_bone.rotation_euler = (0, 0, 0)
        pose_bone.scale = (1, 1, 1)


def loop(*poses: Sequence[float], length: int) -> list[tuple[float, Sequence[float]]]:
    step = length / len(poses)
    return [(round(i * step), pose) for i, pose in enumerate(poses)] + [(length, poses[0])]


def humanoid_clips(rig: bpy.types.Object) -> list[bpy.types.Action]:
    height = rig.data.bones["head"].tail_local.z
    hips_height = rig.data.bones["hips"].head_local.z
    zero = (0, 0, 0)
    idle = clip(
        rig,
        "idle",
        48,
        {
            "chest": loop(zero, (2, 0, 0), length=48),
            "head": loop((-2, 0, 0), (2, 0, 0), length=48),
            "shoulder.L": loop((0, 0, 4), (2, 0, 6), length=48),
            "shoulder.R": loop((0, 0, -4), (2, 0, -6), length=48),
        },
        {"hips": loop(zero, (0, -0.008 * height, 0), length=48)},
    )
    stride, swing, bob = 28, 22, 0.02 * height
    walk = clip(
        rig,
        "walk",
        24,
        {
            "thigh.L": loop((stride, 0, 0), (-stride, 0, 0), length=24),
            "thigh.R": loop((-stride, 0, 0), (stride, 0, 0), length=24),
            "knee.L": loop((-5, 0, 0), (-10, 0, 0), (-5, 0, 0), (-50, 0, 0), length=24),
            "knee.R": loop((-5, 0, 0), (-50, 0, 0), (-5, 0, 0), (-10, 0, 0), length=24),
            "shoulder.L": loop((-swing, 0, 4), (swing, 0, 4), length=24),
            "shoulder.R": loop((swing, 0, -4), (-swing, 0, -4), length=24),
            "chest": loop((4, 3, 0), (4, -3, 0), length=24),
        },
        {"hips": loop(zero, (0, bob, 0), zero, (0, bob, 0), length=24)},
    )
    attack = clip(
        rig,
        "attack",
        24,
        {
            "shoulder.R": [(0, zero), (8, (150, 0, -10)), (12, (50, 0, 0)), (16, (50, 0, 0)), (24, zero)],
            "elbow.R": [(0, zero), (8, (60, 0, 0)), (12, (5, 0, 0)), (24, zero)],
            "chest": [(0, zero), (8, (-8, 20, 0)), (12, (12, -25, 0)), (16, (12, -25, 0)), (24, zero)],
            "thigh.R": [(0, zero), (12, (-15, 0, 0)), (24, zero)],
            "thigh.L": [(0, zero), (12, (20, 0, 0)), (24, zero)],
        },
    )
    hit = clip(
        rig,
        "hit",
        16,
        {
            "chest": [(0, zero), (3, (-18, 0, 0)), (16, zero)],
            "head": [(0, zero), (3, (-20, 0, 0)), (16, zero)],
            "shoulder.L": [(0, zero), (3, (-25, 0, 20)), (16, zero)],
            "shoulder.R": [(0, zero), (3, (-25, 0, -20)), (16, zero)],
        },
        {"hips": [(0, zero), (3, (0, 0, 0.04 * height)), (16, zero)]},
    )
    death = clip(
        rig,
        "death",
        40,
        {
            "hips": [(0, zero), (10, (10, 0, 0)), (30, (-80, 0, 0)), (40, (-85, 0, 0))],
            "chest": [(0, zero), (10, (15, 0, 0)), (30, (0, 0, 0))],
            "head": [(0, zero), (30, (-10, 0, 0))],
            "thigh.L": [(0, zero), (10, (35, 0, 0)), (30, (-20, 0, 0))],
            "thigh.R": [(0, zero), (10, (35, 0, 0)), (30, (-10, 0, 0))],
            "knee.L": [(0, zero), (10, (-60, 0, 0)), (30, (-5, 0, 0))],
            "knee.R": [(0, zero), (10, (-60, 0, 0)), (30, (-25, 0, 0))],
            "shoulder.L": [(0, zero), (30, (-10, 0, 75))],
            "shoulder.R": [(0, zero), (30, (-10, 0, -75))],
        },
        {"hips": [(0, zero), (10, (0, -0.25 * hips_height, 0)), (30, (0, -0.8 * hips_height, 0))]},
    )
    return [idle, walk, attack, hit, death]
