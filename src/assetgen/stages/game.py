import math
from pathlib import Path

import bpy
import numpy as np
from PIL import Image
from scipy import ndimage

from . import main

PREVIEWS = {"front": 0.0, "three_quarter": 35.0, "side": 90.0, "back": 180.0}


def run(folder: Path, state: dict, params: dict) -> dict:
    bpy.ops.wm.read_factory_settings(use_empty=True)
    body = import_mesh(folder / "raw.glb")
    height = params["height"]
    stand_on_ground(body, height)
    raw_triangles = triangle_count(body)
    drop_small_pieces(body, params["keep_fraction"])
    remesh(body, params["voxel"] * height, params["smooth"])
    decimate(body, params["triangles"])
    unwrap(body)
    views = [("front", folder / "cutout.png")]
    if (folder / "cutout_back.png").exists() and params.get("back_view", True):
        views.append(("back", folder / "cutout_back.png"))
    texture = bake_projection(body, folder, views, params["texture_size"], params["posterize"])
    bones = rig(body, params) if params["rig"] == "humanoid" else 0
    shade(body, texture)
    bpy.ops.export_scene.gltf(filepath=str(folder / "game.glb"), export_format="GLB", export_apply=False, export_animations=False)
    render_previews(body, folder)
    return {
        "raw_triangles": raw_triangles,
        "triangles": triangle_count(body),
        "vertices": len(body.data.vertices),
        "bones": bones,
        "unweighted_vertices": unweighted(body) if bones else None,
        "height_m": round(body.dimensions.z, 3),
        "texture_size": params["texture_size"],
    }


def import_mesh(path: Path) -> bpy.types.Object:
    bpy.ops.import_scene.gltf(filepath=str(path))
    meshes = [o for o in bpy.data.objects if o.type == "MESH"]
    for other in [o for o in bpy.data.objects if o.type != "MESH"]:
        bpy.data.objects.remove(other)
    select_only(meshes[0])
    for o in meshes:
        o.select_set(True)
    if len(meshes) > 1:
        bpy.ops.object.join()
    body = bpy.context.view_layer.objects.active
    body.parent = None
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
    body.data.materials.clear()
    body.name = body.data.name = "asset"
    return body


def select_only(obj) -> None:
    bpy.ops.object.select_all(action="DESELECT")
    obj.select_set(True)
    bpy.context.view_layer.objects.active = obj


def coords(obj) -> np.ndarray:
    co = np.empty(len(obj.data.vertices) * 3)
    obj.data.vertices.foreach_get("co", co)
    return co.reshape(-1, 3)


def set_coords(obj, co: np.ndarray) -> None:
    obj.data.vertices.foreach_set("co", co.ravel())
    obj.data.update()


def triangle_count(obj) -> int:
    return sum(len(p.vertices) - 2 for p in obj.data.polygons)


def stand_on_ground(obj, height: float) -> None:
    co = coords(obj)
    low, high = co.min(axis=0), co.max(axis=0)
    scale = height / (high[2] - low[2])
    centre = (low + high) / 2
    co = (co - [centre[0], centre[1], low[2]]) * scale
    set_coords(obj, co)


def drop_small_pieces(obj, keep_fraction: float) -> None:
    import bmesh

    bm = bmesh.new()
    bm.from_mesh(obj.data)
    seen, doomed = set(), []
    total = len(bm.verts)
    for start in bm.verts:
        if start.index in seen:
            continue
        piece, stack = [], [start]
        seen.add(start.index)
        while stack:
            v = stack.pop()
            piece.append(v)
            for edge in v.link_edges:
                other = edge.other_vert(v)
                if other.index not in seen:
                    seen.add(other.index)
                    stack.append(other)
        if len(piece) < keep_fraction * total:
            doomed.extend(piece)
    bmesh.ops.delete(bm, geom=doomed, context="VERTS")
    bm.to_mesh(obj.data)
    bm.free()


def apply_modifier(obj, kind: str, **settings) -> None:
    select_only(obj)
    modifier = obj.modifiers.new(kind.lower(), kind)
    for key, value in settings.items():
        setattr(modifier, key, value)
    bpy.ops.object.modifier_apply(modifier=modifier.name)


def remesh(obj, voxel: float, smooth: int) -> None:
    apply_modifier(obj, "REMESH", mode="VOXEL", voxel_size=voxel, use_smooth_shade=True)
    if smooth:
        apply_modifier(obj, "LAPLACIANSMOOTH", iterations=smooth, lambda_factor=0.5, use_volume_preserve=True)


def decimate(obj, triangles: int) -> None:
    apply_modifier(obj, "TRIANGULATE")
    for _ in range(4):
        current = triangle_count(obj)
        if current <= triangles:
            return
        apply_modifier(obj, "DECIMATE", decimate_type="COLLAPSE", ratio=triangles / current * 0.995, use_collapse_triangulate=True)


def unwrap(obj) -> None:
    select_only(obj)
    bpy.ops.object.mode_set(mode="EDIT")
    bpy.ops.mesh.select_all(action="SELECT")
    bpy.ops.uv.smart_project(angle_limit=math.radians(66), island_margin=0.004)
    bpy.ops.object.mode_set(mode="OBJECT")
    bpy.ops.object.shade_smooth()


def projection_image(cutout: Path, folder: Path, side: str) -> tuple[Path, tuple[int, int, int, int]]:
    rgba = np.asarray(Image.open(cutout).convert("RGBA"))
    solid = ndimage.binary_erosion(rgba[..., 3] > 127, iterations=2)
    rows, cols = np.flatnonzero(solid.any(axis=1)), np.flatnonzero(solid.any(axis=0))
    box = (cols[0], rows[0], cols[-1] + 1, rows[-1] + 1)
    _, nearest = ndimage.distance_transform_edt(~solid, return_indices=True)
    filled = rgba[..., :3][nearest[0], nearest[1]]
    path = folder / f"projection_{side}.png"
    Image.fromarray(filled).save(path)
    return path, box


def projection_uvs(obj, box, size, side: str) -> None:
    width, height = size
    x0, y0, x1, y1 = box
    co = coords(obj)
    low, high = co.min(axis=0), co.max(axis=0)
    across = (co[:, 0] - low[0]) / (high[0] - low[0])
    if side == "back":
        across = 1.0 - across
    u = (x0 + across * (x1 - x0)) / width
    v = 1.0 - (y0 + (high[2] - co[:, 2]) / (high[2] - low[2]) * (y1 - y0)) / height
    layer = obj.data.uv_layers.new(name=f"projection_{side}")
    loops = np.empty(len(obj.data.loops), dtype=np.int64)
    obj.data.loops.foreach_get("vertex_index", loops)
    layer.data.foreach_set("uv", np.stack([u[loops], v[loops]], axis=1).ravel())


def bake_projection(obj, folder: Path, views: list[tuple[str, Path]], size: int, posterize: int) -> Path:
    material = bpy.data.materials.new("bake")
    material.use_nodes = True
    nodes, links = material.node_tree.nodes, material.node_tree.links
    bsdf = nodes["Principled BSDF"]
    colours = {}
    for side, cutout in views:
        source, box = projection_image(cutout, folder, side)
        picture = bpy.data.images.load(str(source))
        projection_uvs(obj, box, picture.size, side)
        lookup = nodes.new("ShaderNodeUVMap")
        lookup.uv_map = f"projection_{side}"
        painted = nodes.new("ShaderNodeTexImage")
        painted.image = picture
        painted.extension = "EXTEND"
        links.new(lookup.outputs["UV"], painted.inputs["Vector"])
        colours[side] = painted.outputs["Color"]
    obj.data.uv_layers.active = obj.data.uv_layers["UVMap"]
    if "back" in colours:
        facing = nodes.new("ShaderNodeNewGeometry")
        axes = nodes.new("ShaderNodeSeparateXYZ")
        ramp = nodes.new("ShaderNodeMapRange")
        ramp.inputs["From Min"].default_value = -0.2
        ramp.inputs["From Max"].default_value = 0.2
        mix = nodes.new("ShaderNodeMix")
        mix.data_type = "RGBA"
        links.new(facing.outputs["Normal"], axes.inputs["Vector"])
        links.new(axes.outputs["Y"], ramp.inputs["Value"])
        links.new(ramp.outputs["Result"], mix.inputs["Factor"])
        links.new(colours["front"], mix.inputs["A"])
        links.new(colours["back"], mix.inputs["B"])
        links.new(mix.outputs["Result"], bsdf.inputs["Base Color"])
    else:
        links.new(colours["front"], bsdf.inputs["Base Color"])
    target = nodes.new("ShaderNodeTexImage")
    target.image = bpy.data.images.new("texture", size, size)
    nodes.active = target
    obj.data.materials.append(material)

    scene = bpy.context.scene
    scene.render.engine = "CYCLES"
    scene.cycles.device = "CPU"
    scene.cycles.samples = 1
    select_only(obj)
    bpy.ops.object.bake(type="DIFFUSE", pass_filter={"COLOR"}, margin=8, uv_layer="UVMap")

    path = folder / "texture.png"
    pixels = np.array(target.image.pixels[:]).reshape(size, size, 4)
    srgb = np.clip(pixels[::-1, :, :3], 0, 1) * 255
    baked = Image.fromarray(srgb.astype(np.uint8))
    if posterize:
        baked = baked.quantize(colors=posterize, method=Image.Quantize.MEDIANCUT).convert("RGB")
    baked.save(path)
    for side, _ in views:
        obj.data.uv_layers.remove(obj.data.uv_layers[f"projection_{side}"])
    obj.data.materials.clear()
    bpy.data.materials.remove(material)
    return path


def shade(obj, texture: Path) -> None:
    material = bpy.data.materials.new("mat_asset")
    material.use_nodes = True
    nodes, links = material.node_tree.nodes, material.node_tree.links
    bsdf = nodes["Principled BSDF"]
    bsdf.inputs["Roughness"].default_value = 0.85
    image = nodes.new("ShaderNodeTexImage")
    image.image = bpy.data.images.load(str(texture))
    links.new(image.outputs["Color"], bsdf.inputs["Base Color"])
    obj.data.materials.append(material)


def joints(obj, params: dict) -> dict:
    co = coords(obj)
    top = co[:, 2].max()
    hips, chest, neck, shoulder = (params.get(k, d) * top for k, d in (("rig_hips", 0.5), ("rig_chest", 0.7), ("rig_neck", 0.82), ("rig_shoulder", 0.78)))
    arm_band = co[(co[:, 2] > hips * 0.8) & (co[:, 2] < shoulder)]
    feet = co[co[:, 2] < top * 0.08]
    found = {"hips": (0, 0, hips), "spine": (0, 0, (hips + chest) / 2), "chest": (0, 0, chest), "neck": (0, 0, neck), "head": (0, 0, neck + (top - neck) * 0.25), "head_end": (0, 0, top)}
    for side, sign in (("L", 1), ("R", -1)):
        reach = arm_band[np.argmax(arm_band[:, 0] * sign)]
        hand = np.array([reach[0] * 0.9, 0.0, reach[2]])
        clavicle = np.array([sign * abs(hand[0]) * 0.12, 0.0, shoulder])
        upper = np.array([sign * abs(hand[0]) * 0.3, 0.0, shoulder])
        foot_side = feet[feet[:, 0] * sign > 0]
        foot_x = np.median(foot_side[:, 0]) if len(foot_side) else sign * top * 0.08
        found |= {
            f"clavicle.{side}": tuple(clavicle),
            f"upper_arm.{side}": tuple(upper),
            f"forearm.{side}": tuple((upper + hand) / 2),
            f"hand.{side}": tuple(hand),
            f"hand_end.{side}": tuple(hand + (hand - upper) / np.linalg.norm(hand - upper) * top * 0.06),
            f"thigh.{side}": (foot_x * 0.8, 0.0, hips * 0.95),
            f"shin.{side}": (foot_x * 0.9, 0.0, hips * 0.5),
            f"foot.{side}": (foot_x, 0.0, top * 0.05),
            f"toe.{side}": (foot_x, -top * 0.07, 0.0),
        }
    return found


def rig(obj, params: dict) -> int:
    at = joints(obj, params)
    chain = [("hips", "hips", "spine", None), ("spine", "spine", "chest", "hips"), ("chest", "chest", "neck", "spine"), ("neck", "neck", "head", "chest"), ("head", "head", "head_end", "neck")]
    for s in ("L", "R"):
        chain += [
            (f"clavicle.{s}", f"clavicle.{s}", f"upper_arm.{s}", "chest"),
            (f"upper_arm.{s}", f"upper_arm.{s}", f"forearm.{s}", f"clavicle.{s}"),
            (f"forearm.{s}", f"forearm.{s}", f"hand.{s}", f"upper_arm.{s}"),
            (f"hand.{s}", f"hand.{s}", f"hand_end.{s}", f"forearm.{s}"),
            (f"thigh.{s}", f"thigh.{s}", f"shin.{s}", "hips"),
            (f"shin.{s}", f"shin.{s}", f"foot.{s}", f"thigh.{s}"),
            (f"foot.{s}", f"foot.{s}", f"toe.{s}", f"shin.{s}"),
        ]
    armature = bpy.data.objects.new("rig", bpy.data.armatures.new("rig"))
    bpy.context.collection.objects.link(armature)
    select_only(armature)
    bpy.ops.object.mode_set(mode="EDIT")
    bones = armature.data.edit_bones
    for name, head, tail, parent in chain:
        bone = bones.new(name)
        bone.head, bone.tail = at[head], at[tail]
        if parent:
            bone.parent = bones[parent]
            bone.use_connect = parent != "hips" and not name.startswith(("clavicle", "thigh"))
    bpy.ops.object.mode_set(mode="OBJECT")
    bpy.ops.object.select_all(action="DESELECT")
    obj.select_set(True)
    armature.select_set(True)
    bpy.context.view_layer.objects.active = armature
    bpy.ops.object.parent_set(type="ARMATURE_AUTO")
    if unweighted(obj) > len(obj.data.vertices) * 0.05:
        obj.vertex_groups.clear()
        bpy.ops.object.parent_set(type="ARMATURE_ENVELOPE")
    return len(chain)


def unweighted(obj) -> int:
    return sum(1 for v in obj.data.vertices if not any(g.weight > 0 for g in v.groups))


def render_previews(obj, folder: Path) -> None:
    scene = bpy.context.scene
    scene.render.engine = "CYCLES"
    scene.cycles.device = "CPU"
    scene.cycles.samples = 16
    scene.render.resolution_x = scene.render.resolution_y = 512
    scene.render.film_transparent = True
    world = bpy.data.worlds.new("flat")
    world.use_nodes = True
    world.node_tree.nodes["Background"].inputs["Strength"].default_value = 0.9
    scene.world = world
    scene.view_settings.view_transform = "Standard"
    sun = bpy.data.objects.new("sun", bpy.data.lights.new("sun", "SUN"))
    sun.data.energy = 2.5
    bpy.context.collection.objects.link(sun)
    camera = bpy.data.objects.new("camera", bpy.data.cameras.new("camera"))
    camera.data.type = "ORTHO"
    size = max(obj.dimensions) * 1.15
    camera.data.ortho_scale = size
    bpy.context.collection.objects.link(camera)
    scene.camera = camera
    centre_z = obj.dimensions.z / 2
    for name, angle in PREVIEWS.items():
        turn = math.radians(angle)
        camera.location = (math.sin(turn) * 10, -math.cos(turn) * 10, centre_z)
        camera.rotation_euler = (math.radians(90), 0, turn)
        sun.rotation_euler = (math.radians(55), 0, turn + math.radians(-30))
        scene.render.filepath = str(folder / f"preview_{name}.png")
        bpy.ops.render.render(write_still=True)


if __name__ == "__main__":
    main("game", run)
