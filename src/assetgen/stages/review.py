import re
from pathlib import Path

import bpy
import numpy as np
from mathutils import Vector
from PIL import Image, ImageDraw

from .. import asset, provenance
from . import main
from .game import PREVIEWS, shoot, studio
from .model import load_glb

BACKGROUND = (0.82, 0.84, 0.87)
CLIP_VIEW = PREVIEWS["three_quarter"]


def run(folder: Path, out: Path, state: dict, params: dict) -> dict:
    bpy.ops.wm.read_factory_settings(use_empty=True)
    objects = load_glb(asset.path(folder, "model.glb"))
    meshes = [o for o in objects if o.type == "MESH"]
    rig = next((o for o in objects if o.type == "ARMATURE"), None)
    own = {a.name: [a] for a in bpy.data.actions}
    for action in bpy.data.actions:
        action.use_fake_user = True
    borrowed: dict[str, list] = {}
    libraries = [asset.resolve(source, folder, state) for source in params["clip_sources"]]
    for library in libraries:
        for name, action in borrow_clips(library):
            borrowed.setdefault(name, []).append(action)
    groups = {**borrowed, **own} if rig else {}
    light_evenly(params["engine"])
    camera, sun = studio(params["resolution"])
    pose(rig, [])
    centre, size = framing(meshes)
    for name, angle in PREVIEWS.items():
        shoot(camera, sun, angle, centre, size, out / f"review_{name}.png")
    clips = {}
    for name in sorted(groups):
        actions = groups[name]
        frames = contact_sheet(rig, name, actions, meshes, camera, sun, params["frames"], out)
        sources = ["model"] if name in own else [a["assetgen_source"] for a in actions]
        driven = set().union(*(animated_bones(a) for a in actions))
        clips[name] = {"frames": frames, "sources": sources, "bones_matched": len(driven & set(rig.pose.bones.keys()))}
    pose(rig, [])
    return {
        "engine": params["engine"],
        "views": [f"review_{name}.png" for name in PREVIEWS],
        "clips": clips,
        "warnings": [
            f"clip {name} drives no bone of the model; its bone names do not match the rig"
            for name, clip in clips.items()
            if clip["bones_matched"] == 0
        ],
        "clip_sources": params["clip_sources"],
        "inputs": {asset.shown(folder, library): provenance.fingerprint(library) for library in libraries},
    }


def borrow_clips(path: Path) -> list[tuple[str, bpy.types.Action]]:
    if not path.exists():
        raise SystemExit(f"clip source {path} does not exist; fix review.clip_sources")
    before = set(bpy.data.actions)
    for obj in load_glb(path):
        bpy.data.objects.remove(obj)
    out = []
    for action in sorted(set(bpy.data.actions) - before, key=lambda a: a.name):
        clip = re.sub(r"[.]\d{3}$", "", action.name)
        action.name = f"{path.stem}.{clip}"
        action["assetgen_source"] = path.stem
        action.use_fake_user = True
        out.append((clip, action))
    return out


def animated_bones(action: bpy.types.Action) -> set[str]:
    paths = (
        curve.data_path
        for layer in action.layers
        for strip in layer.strips
        for bag in strip.channelbags
        for curve in bag.fcurves
    )
    return {match[1] for path in paths if (match := re.match(r'pose\.bones\["(.+?)"\]', path))}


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


def pose(rig, actions) -> None:
    if rig is None:
        return
    animation = rig.animation_data or rig.animation_data_create()
    animation.action = None
    for track in list(animation.nla_tracks):
        animation.nla_tracks.remove(track)
    for pose_bone in rig.pose.bones:
        pose_bone.location = (0, 0, 0)
        pose_bone.rotation_quaternion = (1, 0, 0, 0)
        pose_bone.rotation_euler = (0, 0, 0)
        pose_bone.scale = (1, 1, 1)
    for action in actions:
        strip = animation.nla_tracks.new().strips.new(action.name, 1, action)
        strip.frame_start = action.frame_range[0]
        if action.slots:
            strip.action_slot = action.slots[0]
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


def contact_sheet(rig, name, actions, meshes, camera, sun, count: int, out: Path) -> list[int]:
    pose(rig, actions)
    start = min(a.frame_range[0] for a in actions)
    end = max(a.frame_range[1] for a in actions)
    frames = sorted({round(f) for f in np.linspace(start, end, count)})
    centre, size = framing(meshes, frames)
    pictures = []
    for frame in frames:
        bpy.context.scene.frame_set(frame)
        still = out / f"clip_frame_{frame}.png"
        shoot(camera, sun, CLIP_VIEW, centre, size, still)
        picture = Image.open(still).convert("RGB")
        still.unlink()
        ImageDraw.Draw(picture).text((6, 4), f"{name} {frame}", fill=(20, 20, 20))
        pictures.append(picture)
    sheet = Image.new("RGB", (sum(p.width for p in pictures), pictures[0].height))
    for index, picture in enumerate(pictures):
        sheet.paste(picture, (index * picture.width, 0))
    sheet.save(out / f"clip_{re.sub(r'[^\w.-]+', '_', name)}.png")
    return frames


if __name__ == "__main__":
    main("review", run)
