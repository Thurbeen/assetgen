import math
from pathlib import Path

import bpy
import numpy as np
from PIL import Image, ImageFilter
from scipy import ndimage

from . import main

PREVIEWS = {"front": 0.0, "three_quarter": 35.0, "side": 90.0, "back": 180.0}


def run(folder: Path, state: dict, params: dict) -> dict:
    median = params["texture_median"]
    if median != 0 and (not isinstance(median, int) or median < 1 or median % 2 == 0):
        raise ValueError(f"game.texture_median must be 0 or an odd whole number of pixels, got {median!r}")
    bpy.ops.wm.read_factory_settings(use_empty=True)
    body = import_mesh(folder / "raw.glb")
    body.name = body.data.name = "asset"
    height = params["height"]
    placement = stand_on_ground(body, height)
    raw_triangles = triangle_count(body)
    drop_small_pieces(body, params["keep_fraction"])
    remesh(body, params["voxel"] * height, params["smooth"])
    decimate(body, params["triangles"])
    face_outward(body)
    unwrap(body)
    views = {"front": folder / "cutout.png"}
    for side in ("back", "left", "right"):
        if (folder / f"cutout_{side}.png").exists():
            views[side] = folder / f"cutout_{side}.png"
    texture, fits, disagreement = bake_projection(body, folder, views, params)
    if params["colours"]:
        texture = paint_flat(body, texture, params["colours"])
    normal_map = (
        bake_normal_map(body, folder, placement, params["texture_size"], height, params["keep_fraction"])
        if params["normal_map"] and not params["colours"]
        else None
    )
    shade(body, texture, nearest=bool(params["colours"]), normal_map=normal_map)
    bones, weighting = rig(body, params) if params["rig"] == "humanoid" else (0, None)
    metrics = {
        "raw_triangles": raw_triangles,
        "triangles": triangle_count(body),
        "vertices": len(body.data.vertices),
        "bones": bones,
        "weighting": weighting,
        "unweighted_vertices": unweighted(body) if bones else None,
        "height_m": round(body.dimensions.z, 3),
        "texture_size": params["texture_size"],
        "colours": params["colours"],
        "normal_map": normal_map is not None,
        "view_fit": fits,
        "view_disagreement": disagreement,
        "uv_coverage": None if params["colours"] else uv_coverage(body),
    }
    if params["outline"]:
        add_outline(body, params["outline"])
    metrics["outline_triangles"] = triangle_count(body) - metrics["triangles"]
    bpy.ops.export_scene.gltf(
        filepath=str(folder / "game.glb"), export_format="GLB", export_apply=False, export_animations=False
    )
    render_previews(body, folder)
    return metrics


def import_mesh(path: Path) -> bpy.types.Object:
    before = set(bpy.data.objects)
    bpy.ops.import_scene.gltf(filepath=str(path))
    imported = [o for o in bpy.data.objects if o not in before]
    meshes = [o for o in imported if o.type == "MESH"]
    for other in [o for o in imported if o.type != "MESH"]:
        bpy.data.objects.remove(other)
    select_only(meshes[0])
    for o in meshes:
        o.select_set(True)
    if len(meshes) > 1:
        bpy.ops.object.join()
    mesh = bpy.context.view_layer.objects.active
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
    mesh.data.materials.clear()
    return mesh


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


def stand_on_ground(obj, height: float) -> tuple[np.ndarray, float]:
    co = coords(obj)
    low, high = co.min(axis=0), co.max(axis=0)
    scale = height / (high[2] - low[2])
    origin = np.array([(low[0] + high[0]) / 2, (low[1] + high[1]) / 2, low[2]])
    place(obj, (origin, scale))
    return origin, scale


def place(obj, placement: tuple[np.ndarray, float]) -> None:
    origin, scale = placement
    set_coords(obj, (coords(obj) - origin) * scale)


def face_outward(obj) -> None:
    select_only(obj)
    bpy.ops.object.mode_set(mode="EDIT")
    bpy.ops.mesh.select_all(action="SELECT")
    bpy.ops.mesh.normals_make_consistent(inside=False)
    bpy.ops.object.mode_set(mode="OBJECT")


def drop_small_pieces(obj, keep_fraction: float) -> None:
    import bmesh
    from scipy.sparse import coo_matrix
    from scipy.sparse.csgraph import connected_components

    edges = np.empty(len(obj.data.edges) * 2, dtype=np.int64)
    obj.data.edges.foreach_get("vertices", edges)
    edges = edges.reshape(-1, 2)
    count = len(obj.data.vertices)
    graph = coo_matrix((np.ones(len(edges)), (edges[:, 0], edges[:, 1])), shape=(count, count))
    _, piece = connected_components(graph, directed=False)
    sizes = np.bincount(piece)
    doomed = np.flatnonzero(sizes[piece] < keep_fraction * count)
    if not len(doomed):
        return
    bm = bmesh.new()
    bm.from_mesh(obj.data)
    bm.verts.ensure_lookup_table()
    bmesh.ops.delete(bm, geom=[bm.verts[i] for i in doomed], context="VERTS")
    bm.to_mesh(obj.data)
    bm.free()


def apply_modifier(obj, kind: str, **settings) -> None:
    select_only(obj)
    modifier = obj.modifiers.new(kind.lower(), kind)
    for key, value in settings.items():
        setattr(modifier, key, value)
    bpy.ops.object.modifier_apply(modifier=modifier.name)


def remesh(obj, voxel: float, smooth: int) -> None:
    if voxel > 0:
        apply_modifier(obj, "REMESH", mode="VOXEL", voxel_size=voxel, use_smooth_shade=True)
    if smooth:
        apply_modifier(obj, "LAPLACIANSMOOTH", iterations=smooth, lambda_factor=0.5, use_volume_preserve=True)


def decimate(obj, triangles: int) -> None:
    import pymeshlab

    apply_modifier(obj, "TRIANGULATE")
    if triangle_count(obj) <= triangles:
        return
    faces = np.empty(len(obj.data.polygons) * 3, dtype=np.int64)
    obj.data.polygons.foreach_get("vertices", faces)
    meshes = pymeshlab.MeshSet()
    meshes.add_mesh(pymeshlab.Mesh(coords(obj), faces.reshape(-1, 3)))
    meshes.meshing_decimation_quadric_edge_collapse(
        targetfacenum=triangles, preservenormal=True, optimalplacement=True, qualitythr=0.5
    )
    small = meshes.current_mesh()
    mesh = obj.data
    mesh.clear_geometry()
    mesh.from_pydata(small.vertex_matrix().tolist(), [], small.face_matrix().tolist())
    mesh.update()


def unwrap(obj) -> None:
    select_only(obj)
    bpy.ops.object.mode_set(mode="EDIT")
    bpy.ops.mesh.select_all(action="SELECT")
    bpy.ops.uv.smart_project(angle_limit=math.radians(66), island_margin=0.004)
    bpy.ops.object.mode_set(mode="OBJECT")
    bpy.ops.object.shade_smooth()


VIEW_AXES = {
    "front": (np.array([1.0, 0.0, 0.0]), np.array([0.0, -1.0, 0.0])),
    "back": (np.array([-1.0, 0.0, 0.0]), np.array([0.0, 1.0, 0.0])),
    "left": (np.array([0.0, 1.0, 0.0]), np.array([1.0, 0.0, 0.0])),
    "right": (np.array([0.0, -1.0, 0.0]), np.array([-1.0, 0.0, 0.0])),
}


def subject(cutout: Path) -> tuple[np.ndarray, np.ndarray, tuple[int, int, int, int]]:
    rgba = np.asarray(Image.open(cutout).convert("RGBA"))
    solid = ndimage.binary_erosion(rgba[..., 3] > 127, iterations=2)
    rows, cols = np.flatnonzero(solid.any(axis=1)), np.flatnonzero(solid.any(axis=0))
    return rgba, solid, (cols[0], rows[0], cols[-1] + 1, rows[-1] + 1)


def silhouette(obj, across_axis: np.ndarray, size: tuple[int, int]) -> np.ndarray:
    from PIL import ImageDraw

    co = coords(obj)
    across, up = co @ across_axis, co[:, 2]
    u = (across - across.min()) / np.ptp(across) * (size[0] - 1)
    v = (up.max() - up) / np.ptp(up) * (size[1] - 1)
    canvas = Image.new("L", size)
    draw = ImageDraw.Draw(canvas)
    for poly in obj.data.polygons:
        draw.polygon([(u[i], v[i]) for i in poly.vertices], fill=255)
    return np.asarray(canvas) > 0


def overlap(a: np.ndarray, b: np.ndarray) -> float:
    return float((a & b).sum() / max((a | b).sum(), 1))


def projection_image(obj, cutout: Path, folder: Path, side: str) -> tuple[Path, tuple[int, int, int, int], float, bool]:
    rgba, solid, box = subject(cutout)
    x0, y0, x1, y1 = box
    crop = Image.fromarray(solid[y0:y1, x0:x1]).resize((128, 256))
    seen = np.asarray(crop) > 0
    mesh_view = silhouette(obj, VIEW_AXES[side][0], (128, 256))
    fit, flipped_fit = overlap(seen, mesh_view), overlap(seen[:, ::-1], mesh_view)
    flipped = side in ("left", "right") and flipped_fit > fit
    _, nearest = ndimage.distance_transform_edt(~solid, return_indices=True)
    filled = rgba[..., :3][nearest[0], nearest[1]]
    if flipped:
        filled = filled[:, ::-1]
        box = (rgba.shape[1] - x1, y0, rgba.shape[1] - x0, y1)
    path = folder / f"projection_{side}.png"
    Image.fromarray(np.ascontiguousarray(filled)).save(path)
    return path, box, round(flipped_fit if flipped else fit, 3), flipped


def projection_uvs(obj, box, size, side: str) -> None:
    width, height = size
    x0, y0, x1, y1 = box
    co = coords(obj)
    across, up = co @ VIEW_AXES[side][0], co[:, 2]
    u = (x0 + (across - across.min()) / np.ptp(across) * (x1 - x0)) / width
    v = 1.0 - (y0 + (up.max() - up) / np.ptp(up) * (y1 - y0)) / height
    layer = obj.data.uv_layers.new(name=f"projection_{side}")
    loops = np.empty(len(obj.data.loops), dtype=np.int64)
    obj.data.loops.foreach_get("vertex_index", loops)
    layer.data.foreach_set("uv", np.stack([u[loops], v[loops]], axis=1).ravel())


def bake(obj, material, target, kind: str) -> np.ndarray:
    nodes = material.node_tree.nodes
    nodes.active = target
    select_only(obj)
    if kind == "NORMAL":
        bpy.ops.object.bake(type="NORMAL", normal_space="OBJECT", margin=8, uv_layer="UVMap")
    elif kind == "EMIT":
        bpy.ops.object.bake(type="EMIT", margin=8, uv_layer="UVMap")
    else:
        bpy.ops.object.bake(type="DIFFUSE", pass_filter={"COLOR"}, margin=8, uv_layer="UVMap")
    size = target.image.size[0]
    pixels = np.empty(size * size * 4, dtype=np.float32)
    target.image.pixels.foreach_get(pixels)
    return pixels.reshape(size, size, 4)[::-1, :, :3]


def bake_positions(obj, material, target) -> np.ndarray:
    co = coords(obj)
    low, span = co.min(axis=0), np.ptp(co, axis=0)
    nodes, links = material.node_tree.nodes, material.node_tree.links
    output = nodes["Material Output"]
    shader = output.inputs["Surface"].links[0].from_socket
    geometry = nodes.new("ShaderNodeNewGeometry")
    shift = nodes.new("ShaderNodeVectorMath")
    shift.operation = "SUBTRACT"
    shift.inputs[1].default_value = tuple(low)
    scale = nodes.new("ShaderNodeVectorMath")
    scale.operation = "DIVIDE"
    scale.inputs[1].default_value = tuple(span)
    glow = nodes.new("ShaderNodeEmission")
    links.new(geometry.outputs["Position"], shift.inputs[0])
    links.new(shift.outputs["Vector"], scale.inputs[0])
    links.new(scale.outputs["Vector"], glow.inputs["Color"])
    links.new(glow.outputs["Emission"], output.inputs["Surface"])
    baked = bake(obj, material, target, "EMIT")
    links.new(shader, output.inputs["Surface"])
    return low + baked * span


def surface_points(obj, per_triangle: int = 12) -> np.ndarray:
    co = coords(obj)
    triangles = np.array([p.vertices[:] for p in obj.data.polygons if len(p.vertices) == 3])
    rng = np.random.default_rng(0)
    a, b = rng.random((2, len(triangles), per_triangle, 1))
    fold = a + b > 1
    a, b = np.where(fold, 1 - a, a), np.where(fold, 1 - b, b)
    corners = co[triangles]
    points = (
        corners[:, None, 0]
        + a * (corners[:, None, 1] - corners[:, None, 0])
        + b * (corners[:, None, 2] - corners[:, None, 0])
    )
    return np.concatenate([co, points.reshape(-1, 3)])


def visible(positions: np.ndarray, surface: np.ndarray, side: str, cells: int = 160) -> np.ndarray:
    across_axis, toward = VIEW_AXES[side]
    height = np.ptp(surface[:, 2])
    cell = height / cells

    def grid(points):
        return np.floor((points @ across_axis) / cell).astype(int), np.floor(points[:, 2] / cell).astype(int)

    u, v = grid(surface)
    u0, v0 = u.min(), v.min()
    depth = np.full((u.max() - u0 + 1, v.max() - v0 + 1), -np.inf)
    np.maximum.at(depth, (u - u0, v - v0), surface @ toward)
    depth = ndimage.grey_dilation(depth, size=3)
    flat = positions.reshape(-1, 3)
    tu, tv = grid(flat)
    tu = np.clip(tu - u0, 0, depth.shape[0] - 1)
    tv = np.clip(tv - v0, 0, depth.shape[1] - 1)
    seen = flat @ toward >= depth[tu, tv] - height * 0.02
    return seen.reshape(positions.shape[:2]).astype(float)


def bake_projection(obj, folder: Path, views: dict[str, Path], params: dict) -> tuple[Path, dict, float]:
    size, sharpness = params["texture_size"], params["view_sharpness"]
    scene = bpy.context.scene
    scene.render.engine = "CYCLES"
    scene.cycles.device = "CPU"
    scene.cycles.samples = 1
    material = bpy.data.materials.new("bake")
    material.use_nodes = True
    nodes, links = material.node_tree.nodes, material.node_tree.links
    bsdf = nodes["Principled BSDF"]
    lookup = nodes.new("ShaderNodeUVMap")
    painted = nodes.new("ShaderNodeTexImage")
    painted.extension = "EXTEND"
    links.new(lookup.outputs["UV"], painted.inputs["Vector"])
    links.new(painted.outputs["Color"], bsdf.inputs["Base Color"])
    target = nodes.new("ShaderNodeTexImage")
    target.image = bpy.data.images.new("bake", size, size)
    obj.data.materials.append(material)

    colours, fits = {}, {}
    for side, cutout in views.items():
        source, box, fit, flipped = projection_image(obj, cutout, folder, side)
        picture = bpy.data.images.load(str(source))
        projection_uvs(obj, box, picture.size, side)
        obj.data.uv_layers.active = obj.data.uv_layers["UVMap"]
        lookup.uv_map = f"projection_{side}"
        painted.image = picture
        colours[side] = bake(obj, material, target, "DIFFUSE")
        fits[side] = {"silhouette_iou": fit, "mirrored": flipped}
        obj.data.uv_layers.remove(obj.data.uv_layers[f"projection_{side}"])

    normal_target = nodes.new("ShaderNodeTexImage")
    normal_target.image = bpy.data.images.new("normals", size, size, float_buffer=True)
    normal_target.image.colorspace_settings.name = "Non-Color"
    normals = bake(obj, material, normal_target, "NORMAL") * 2.0 - 1.0
    positions = bake_positions(obj, material, normal_target)
    surface = surface_points(obj)
    facing = {
        side: np.clip(normals @ VIEW_AXES[side][1], 0, None) * visible(positions, surface, side) for side in colours
    }
    weights = {side: facing[side] ** sharpness for side in colours}
    total = sum(weights.values())
    blended = sum(colours[side] * weights[side][..., None] for side in colours)
    blended = np.where(total[..., None] > 1e-6, blended / np.maximum(total, 1e-6)[..., None], colours["front"])
    written = np.abs(np.linalg.norm(normals, axis=-1) - 1) < 0.2
    disagreement = view_disagreement(colours, weights, blended, written)
    best_facing = np.max(list(facing.values()), axis=0)
    blended = fill_from_well_seen(blended, positions, written, best_facing >= params["min_facing"])

    path = folder / "texture.png"
    baked = Image.fromarray((np.clip(blended, 0, 1) * 255).astype(np.uint8))
    if params["texture_median"]:
        baked = baked.filter(ImageFilter.MedianFilter(params["texture_median"]))
    if params["posterize"]:
        baked = baked.quantize(colors=params["posterize"], method=Image.Quantize.MEDIANCUT).convert("RGB")
    baked.save(path)
    obj.data.materials.clear()
    bpy.data.materials.remove(material)
    return path, fits, disagreement


PALETTE_CELL = 4
FACE_SAMPLES = np.array([[1, 1, 1], [4, 1, 1], [1, 4, 1], [1, 1, 4]], dtype=np.float32) / np.array([[3], [6], [6], [6]])


def paint_flat(obj, texture: Path, colours: int) -> Path:
    mesh = obj.data
    image = np.asarray(Image.open(texture).convert("RGB"), dtype=np.float32)
    size = image.shape[0]
    corners = face_corner_loops(mesh)
    uv = np.empty(len(mesh.loops) * 2, dtype=np.float32)
    mesh.uv_layers["UVMap"].data.foreach_get("uv", uv)
    corner_uv = uv.reshape(-1, 2)[corners]
    points = np.einsum("sc,fcd->fsd", FACE_SAMPLES, corner_uv)
    x = np.clip((points[..., 0] * size).astype(int), 0, size - 1)
    y = np.clip(((1 - points[..., 1]) * size).astype(int), 0, size - 1)
    face_colours = image[y, x].mean(axis=1)
    areas = np.empty(len(mesh.polygons), dtype=np.float32)
    mesh.polygons.foreach_get("area", areas)
    palette, labels = weighted_kmeans(face_colours, areas, colours)

    width = len(palette) * PALETTE_CELL
    cells = np.repeat(np.repeat(palette[None].round().astype(np.uint8), PALETTE_CELL, axis=1), PALETTE_CELL, axis=0)
    path = texture.with_name("palette.png")
    Image.fromarray(cells).save(path)
    uv = uv.reshape(-1, 2)
    uv[corners] = np.stack([(labels * PALETTE_CELL + PALETTE_CELL / 2) / width, np.full(len(labels), 0.5)], axis=1)[
        :, None
    ]
    mesh.uv_layers["UVMap"].data.foreach_set("uv", uv.ravel())
    for polygon in mesh.polygons:
        polygon.use_smooth = False
    return path


def face_corner_loops(mesh) -> np.ndarray:
    starts = np.empty(len(mesh.polygons), dtype=np.int64)
    mesh.polygons.foreach_get("loop_start", starts)
    return starts[:, None] + np.arange(3)


def weighted_kmeans(points: np.ndarray, weights: np.ndarray, k: int, rounds: int = 30) -> tuple[np.ndarray, np.ndarray]:
    rng = np.random.default_rng(0)
    weights = weights + 1e-9
    centres = [points[rng.choice(len(points), p=weights / weights.sum())]]
    for _ in range(1, k):
        nearest = np.min([((points - c) ** 2).sum(axis=1) for c in centres], axis=0) * weights
        if not nearest.sum():
            break
        centres.append(points[rng.choice(len(points), p=nearest / nearest.sum())])
    centres = np.array(centres)
    for _ in range(rounds):
        labels = ((points[:, None] - centres[None]) ** 2).sum(axis=2).argmin(axis=1)
        for i in range(len(centres)):
            mine = labels == i
            if mine.any():
                centres[i] = np.average(points[mine], axis=0, weights=weights[mine])
    return centres, labels


def bake_normal_map(body, folder: Path, placement, size: int, height: float, keep_fraction: float) -> Path:
    high = import_mesh(folder / "raw.glb")
    place(high, placement)
    drop_small_pieces(high, keep_fraction)

    scene = bpy.context.scene
    scene.render.engine = "CYCLES"
    scene.cycles.device = "CPU"
    scene.cycles.samples = 1
    material = bpy.data.materials.new("normal_bake")
    material.use_nodes = True
    target = material.node_tree.nodes.new("ShaderNodeTexImage")
    target.image = bpy.data.images.new("normal_map", size, size)
    target.image.colorspace_settings.name = "Non-Color"
    material.node_tree.nodes.active = target
    body.data.materials.append(material)
    select_only(body)
    high.select_set(True)
    bpy.ops.object.shade_smooth()
    bpy.ops.object.bake(
        type="NORMAL",
        normal_space="TANGENT",
        use_selected_to_active=True,
        cage_extrusion=0.01 * height,
        max_ray_distance=0.03 * height,
        margin=8,
        uv_layer="UVMap",
    )
    path = folder / "normal.png"
    target.image.filepath_raw = str(path)
    target.image.file_format = "PNG"
    target.image.save()
    bpy.data.meshes.remove(high.data)
    body.data.materials.clear()
    bpy.data.materials.remove(material)
    return path


def add_outline(body, thickness: float) -> None:
    material = bpy.data.materials.new("outline")
    material.use_nodes = True
    bsdf = material.node_tree.nodes["Principled BSDF"]
    bsdf.inputs["Base Color"].default_value = (0.02, 0.02, 0.02, 1.0)
    bsdf.inputs["Roughness"].default_value = 1.0
    material.use_backface_culling = True
    shell = body.copy()
    shell.data = body.data.copy()
    bpy.context.collection.objects.link(shell)
    normals = np.empty(len(shell.data.vertices) * 3)
    shell.data.vertices.foreach_get("normal", normals)
    set_coords(shell, coords(shell) + normals.reshape(-1, 3) * thickness)
    shell.data.materials.clear()
    shell.data.materials.append(material)
    select_only(shell)
    bpy.ops.object.mode_set(mode="EDIT")
    bpy.ops.mesh.select_all(action="SELECT")
    bpy.ops.mesh.flip_normals()
    bpy.ops.object.mode_set(mode="OBJECT")
    select_only(shell)
    body.select_set(True)
    bpy.context.view_layer.objects.active = body
    bpy.ops.object.join()


def uv_coverage(obj) -> float:
    corners = face_corner_loops(obj.data)
    uv = np.empty(len(obj.data.loops) * 2, dtype=np.float64)
    obj.data.uv_layers["UVMap"].data.foreach_get("uv", uv)
    a, b, c = (uv.reshape(-1, 2)[corners[:, i]] for i in range(3))
    ab, ac = b - a, c - a
    return round(float(np.abs(ab[:, 0] * ac[:, 1] - ab[:, 1] * ac[:, 0]).sum() / 2), 3)


def fill_from_well_seen(
    colours: np.ndarray, positions: np.ndarray, written: np.ndarray, seen: np.ndarray
) -> np.ndarray:
    from scipy.spatial import cKDTree

    trusted = written & seen
    doubtful = written & ~seen
    if not trusted.any() or not doubtful.any():
        return colours
    _, nearest = cKDTree(positions[trusted]).query(positions[doubtful])
    filled = colours.copy()
    filled[doubtful] = colours[trusted][nearest]
    return filled


def view_disagreement(colours: dict, weights: dict, blended: np.ndarray, written: np.ndarray) -> float:
    total = sum(weights.values())
    spread = sum(weights[side] * np.abs(colours[side] - blended).mean(axis=-1) for side in colours)
    strongest = np.max(list(weights.values()), axis=0)
    contested = written & (total > 1e-6) & (strongest < 0.9 * total)
    if not contested.any():
        return 0.0
    return round(float(spread[contested].sum() / total[contested].sum() * 255), 2)


def shade(obj, texture: Path, nearest: bool = False, normal_map: Path | None = None) -> None:
    material = bpy.data.materials.new("mat_asset")
    material.use_nodes = True
    nodes, links = material.node_tree.nodes, material.node_tree.links
    bsdf = nodes["Principled BSDF"]
    bsdf.inputs["Roughness"].default_value = 0.85
    image = nodes.new("ShaderNodeTexImage")
    image.image = bpy.data.images.load(str(texture))
    if nearest:
        image.interpolation = "Closest"
    if normal_map:
        bumps = nodes.new("ShaderNodeTexImage")
        bumps.image = bpy.data.images.load(str(normal_map))
        bumps.image.colorspace_settings.name = "Non-Color"
        mapped = nodes.new("ShaderNodeNormalMap")
        links.new(bumps.outputs["Color"], mapped.inputs["Color"])
        links.new(mapped.outputs["Normal"], bsdf.inputs["Normal"])
    links.new(image.outputs["Color"], bsdf.inputs["Base Color"])
    obj.data.materials.append(material)


def joints(obj, params: dict) -> dict:
    co = coords(obj)
    top = co[:, 2].max()
    hips, chest, neck, shoulder = (
        params.get(k, d) * top
        for k, d in (("rig_hips", 0.5), ("rig_chest", 0.7), ("rig_neck", 0.82), ("rig_shoulder", 0.78))
    )
    arm_band = co[(co[:, 2] > hips * 0.8) & (co[:, 2] < shoulder)]
    feet = co[co[:, 2] < top * 0.08]
    found = {
        "hips": (0, 0, hips),
        "spine": (0, 0, (hips + chest) / 2),
        "chest": (0, 0, chest),
        "neck": (0, 0, neck),
        "head": (0, 0, neck + (top - neck) * 0.25),
        "head_end": (0, 0, top),
    }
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


def rig(obj, params: dict) -> tuple[int, str]:
    at = joints(obj, params)
    chain = [
        ("hips", "hips", "spine", None),
        ("spine", "spine", "chest", "hips"),
        ("chest", "chest", "neck", "spine"),
        ("neck", "neck", "head", "chest"),
        ("head", "head", "head_end", "neck"),
    ]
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
    weighting = "bone heat"
    if unweighted(obj) > len(obj.data.vertices) * 0.05:
        obj.vertex_groups.clear()
        bpy.ops.object.parent_set(type="ARMATURE_ENVELOPE")
        weighting = "envelope"
    if unweighted(obj) > len(obj.data.vertices) * 0.05:
        raise RuntimeError(f"rigging left {unweighted(obj)} of {len(obj.data.vertices)} vertices without weights")
    return len(chain), weighting


def unweighted(obj) -> int:
    return sum(1 for v in obj.data.vertices if not any(g.weight > 0 for g in v.groups))


def cull_outline_for_cycles() -> None:
    material = bpy.data.materials.get("outline")
    if not material:
        return
    nodes, links = material.node_tree.nodes, material.node_tree.links
    output = nodes["Material Output"]
    front = nodes.new("ShaderNodeMath")
    front.operation = "SUBTRACT"
    front.inputs[0].default_value = 1.0
    links.new(nodes.new("ShaderNodeNewGeometry").outputs["Backfacing"], front.inputs[1])
    seen = nodes.new("ShaderNodeMath")
    seen.operation = "MULTIPLY"
    links.new(front.outputs["Value"], seen.inputs[0])
    links.new(nodes.new("ShaderNodeLightPath").outputs["Is Camera Ray"], seen.inputs[1])
    mix = nodes.new("ShaderNodeMixShader")
    links.new(seen.outputs["Value"], mix.inputs["Fac"])
    links.new(nodes.new("ShaderNodeBsdfTransparent").outputs["BSDF"], mix.inputs[1])
    links.new(nodes["Principled BSDF"].outputs["BSDF"], mix.inputs[2])
    links.new(mix.outputs["Shader"], output.inputs["Surface"])


def render_previews(obj, folder: Path) -> None:
    cull_outline_for_cycles()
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
