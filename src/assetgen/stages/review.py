import re
from pathlib import Path

import bpy
import numpy as np
from mathutils import Vector
from PIL import Image, ImageDraw

from .. import asset
from . import main
from .game import PREVIEWS, shoot, studio
from .model import load_glb

BACKGROUND = (0.82, 0.84, 0.87)
CLIP_VIEW = PREVIEWS["three_quarter"]


def run(folder: Path, state: dict, params: dict) -> dict:
    bpy.ops.wm.read_factory_settings(use_empty=True)
    objects = load_glb(folder / "model.glb")
    meshes = [o for o in objects if o.type == "MESH"]
    rig = next((o for o in objects if o.type == "ARMATURE"), None)
    for source in params["clip_sources"]:
        borrow_clips(asset.resolve(source, folder, state))
    light_evenly(params["engine"])
    camera, sun = studio(params["resolution"])
    pose(rig, None)
    centre, size = framing(meshes)
    for name, angle in PREVIEWS.items():
        shoot(camera, sun, angle, centre, size, folder / f"review_{name}.png")
    for old in folder.glob("clip_*.png"):
        old.unlink()
    actions = sorted(bpy.data.actions, key=lambda a: a.name) if rig else []
    clips = {}
    for action in actions:
        clips[action.name] = contact_sheet(rig, action, meshes, camera, sun, params["frames"], folder)
    pose(rig, None)
    return {
        "engine": params["engine"],
        "views": [f"review_{name}.png" for name in PREVIEWS],
        "clips": clips,
        "clip_sources": params["clip_sources"],
    }


def borrow_clips(path: Path) -> None:
    if not path.exists():
        raise SystemExit(f"clip source {path} does not exist; fix review.clip_sources")
    before = set(bpy.data.actions)
    for obj in load_glb(path):
        bpy.data.objects.remove(obj)
    for action in set(bpy.data.actions) - before:
        action.name = f"{path.stem}.{re.sub(r'[.]\d{3}$', '', action.name)}"
        action.use_fake_user = True


def light_evenly(engine: str) -> None:
    scene = bpy.context.scene
    world = bpy.data.worlds.new("review")
    world.color = BACKGROUND
    scene.world = world
    scene.render.film_transparent = False
    if engine == "workbench":
        scene.render.engine = "BLENDER_WORKBENCH"
        shading = scene.display.shading
        shading.light = "STUDIO"
        shading.color_type = "MATERIAL"
        shading.show_object_outline = True
        for material in bpy.data.materials:
            material.diffuse_color = base_colour(material)
    elif engine == "eevee":
        scene.render.engine = "BLENDER_EEVEE"
        world.use_nodes = True
        world.node_tree.nodes["Background"].inputs["Color"].default_value = (*BACKGROUND, 1.0)
        world.node_tree.nodes["Background"].inputs["Strength"].default_value = 1.5
    else:
        raise SystemExit(f"unknown review.engine {engine!r}; engines: workbench, eevee")


def base_colour(material) -> tuple[float, float, float, float]:
    if material.node_tree:
        for node in material.node_tree.nodes:
            if node.type == "BSDF_PRINCIPLED":
                return tuple(node.inputs["Base Color"].default_value)
    return tuple(material.diffuse_color)


def pose(rig, action) -> None:
    if rig is None:
        return
    animation = rig.animation_data or rig.animation_data_create()
    for track in animation.nla_tracks:
        track.mute = True
    for pose_bone in rig.pose.bones:
        pose_bone.location = (0, 0, 0)
        pose_bone.rotation_quaternion = (1, 0, 0, 0)
        pose_bone.rotation_euler = (0, 0, 0)
        pose_bone.scale = (1, 1, 1)
    animation.action = action
    if action and animation.action_slot is None and action.slots:
        animation.action_slot = action.slots[0]
    bpy.context.scene.frame_set(bpy.context.scene.frame_current)


def framing(meshes, frames=(None,)) -> tuple[Vector, float]:
    corners = []
    scene = bpy.context.scene
    for frame in frames:
        if frame is not None:
            scene.frame_set(frame)
        depsgraph = bpy.context.evaluated_depsgraph_get()
        for mesh in meshes:
            evaluated = mesh.evaluated_get(depsgraph)
            corners += [evaluated.matrix_world @ Vector(c) for c in evaluated.bound_box]
    points = np.array(corners)
    low, high = points.min(axis=0), points.max(axis=0)
    span = high - low
    return Vector((low + high) / 2), float(max(span[2], np.hypot(span[0], span[1]))) * 1.1


def contact_sheet(rig, action, meshes, camera, sun, count: int, folder: Path) -> list[int]:
    pose(rig, action)
    start, end = action.frame_range
    frames = sorted({round(f) for f in np.linspace(start, end, count)})
    centre, size = framing(meshes, frames)
    pictures = []
    for frame in frames:
        bpy.context.scene.frame_set(frame)
        still = folder / f"clip_frame_{frame}.png"
        shoot(camera, sun, CLIP_VIEW, centre, size, still)
        picture = Image.open(still).convert("RGB")
        still.unlink()
        ImageDraw.Draw(picture).text((6, 4), f"{action.name} {frame}", fill=(20, 20, 20))
        pictures.append(picture)
    sheet = Image.new("RGB", (sum(p.width for p in pictures), pictures[0].height))
    for index, picture in enumerate(pictures):
        sheet.paste(picture, (index * picture.width, 0))
    sheet.save(folder / f"clip_{re.sub(r'[^\w.-]+', '_', action.name)}.png")
    return frames


if __name__ == "__main__":
    main("review", run)
