from collections.abc import Sequence

import bpy  # isort: skip  -- pip bpy must load before bmesh and mathutils can import
import bmesh
from mathutils import Euler, Matrix, Vector

Point = Sequence[float]


def reset() -> None:
    bpy.ops.wm.read_factory_settings(use_empty=True)


def toon(colour: str) -> bpy.types.Material:
    name = f"toon_{colour.lstrip('#').lower()}"
    if name in bpy.data.materials:
        return bpy.data.materials[name]
    rgba = (*srgb_to_linear(colour), 1.0)
    material = bpy.data.materials.new(name)
    material.use_nodes = True
    bsdf = material.node_tree.nodes["Principled BSDF"]
    bsdf.inputs["Base Color"].default_value = rgba
    bsdf.inputs["Roughness"].default_value = 1.0
    bsdf.inputs["Specular IOR Level"].default_value = 0.0
    material.diffuse_color = rgba
    return material


def srgb_to_linear(colour: str) -> tuple[float, float, float]:
    channels = [int(colour.lstrip("#")[i : i + 2], 16) / 255 for i in (0, 2, 4)]
    return tuple(c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4 for c in channels)


def part(name: str, mesh: bmesh.types.BMesh, material: bpy.types.Material, flat: bool = True) -> bpy.types.Object:
    data = bpy.data.meshes.new(name)
    mesh.to_mesh(data)
    mesh.free()
    data.materials.append(material)
    for polygon in data.polygons:
        polygon.use_smooth = not flat
    obj = bpy.data.objects.new(name, data)
    bpy.context.scene.collection.objects.link(obj)
    return obj


def placed(mesh: bmesh.types.BMesh, matrix: Matrix) -> bmesh.types.BMesh:
    bmesh.ops.transform(mesh, matrix=matrix, verts=mesh.verts)
    return mesh


def blob(
    name: str, at: Point, size: Point, material, rotation: Point = (0, 0, 0), segments: int = 12, smooth: bool = True
) -> bpy.types.Object:
    mesh = bmesh.new()
    bmesh.ops.create_uvsphere(mesh, u_segments=segments, v_segments=max(segments // 2, 4), radius=1.0)
    matrix = Matrix.Translation(at) @ Euler(rotation).to_matrix().to_4x4() @ Matrix.Diagonal((*size, 1.0))
    return part(name, placed(mesh, matrix), material, flat=not smooth)


def cylinder(
    name: str, start: Point, end: Point, radius: float, material, taper: float = 1.0, sides: int = 10
) -> bpy.types.Object:
    start, end = Vector(start), Vector(end)
    axis = end - start
    mesh = bmesh.new()
    bmesh.ops.create_cone(
        mesh, cap_ends=True, segments=sides, radius1=radius, radius2=radius * taper, depth=axis.length
    )
    turn = axis.to_track_quat("Z", "Y").to_matrix().to_4x4()
    return part(name, placed(mesh, Matrix.Translation((start + end) / 2) @ turn), material)


def cone(name: str, base: Point, tip: Point, radius: float, material, sides: int = 8) -> bpy.types.Object:
    return cylinder(name, base, tip, radius, material, taper=0.0, sides=sides)


def box(
    name: str, at: Point, size: Point, material, bevel: float = 0.0, rotation: Point = (0, 0, 0)
) -> bpy.types.Object:
    mesh = bmesh.new()
    bmesh.ops.create_cube(mesh, size=1.0)
    if bevel:
        bmesh.ops.bevel(mesh, geom=mesh.edges, offset=bevel / min(size), segments=1, affect="EDGES")
    matrix = Matrix.Translation(at) @ Euler(rotation).to_matrix().to_4x4() @ Matrix.Diagonal((*size, 1.0))
    return part(name, placed(mesh, matrix), material)


def tube(name: str, points: Sequence[Point], radius: float, material, taper: float = 1.0, sides: int = 8):
    curve = bpy.data.curves.new(name, "CURVE")
    curve.dimensions = "3D"
    curve.bevel_depth = radius
    curve.bevel_resolution = max(sides // 4 - 1, 0)
    curve.use_fill_caps = True
    spline = curve.splines.new("POLY")
    spline.points.add(len(points) - 1)
    for index, (point, co) in enumerate(zip(spline.points, points)):
        point.co = (*co, 1.0)
        point.radius = 1.0 + (taper - 1.0) * index / (len(points) - 1)
    holder = bpy.data.objects.new(name, curve)
    bpy.context.scene.collection.objects.link(holder)
    data = bpy.data.meshes.new_from_object(holder.evaluated_get(bpy.context.evaluated_depsgraph_get()))
    bpy.data.objects.remove(holder)
    bpy.data.curves.remove(curve)
    mesh = bmesh.new()
    mesh.from_mesh(data)
    bpy.data.meshes.remove(data)
    return part(name, mesh, material)


def horn(name: str, points: Sequence[Point], radius: float, material, sides: int = 8) -> bpy.types.Object:
    return tube(name, points, radius, material, taper=0.05, sides=sides)


def other_side(name: str) -> str:
    for left, right in ((".L", ".R"), ("_L", "_R"), ("_l", "_r")):
        if name.endswith(left):
            return name.removesuffix(left) + right
        if name.endswith(right):
            return name.removesuffix(right) + left
    return name


def mirror(obj: bpy.types.Object) -> bpy.types.Object:
    twin = obj.copy()
    twin.data = obj.data.copy()
    twin.name = twin.data.name = other_side(obj.name)
    twin.data.transform(Matrix.Diagonal((-1.0, 1.0, 1.0, 1.0)))
    twin.data.flip_normals()
    for group in twin.vertex_groups:
        group.name = other_side(group.name)
    for collection in obj.users_collection:
        collection.objects.link(twin)
    return twin


def triangles(obj: bpy.types.Object) -> int:
    obj.data.calc_loop_triangles()
    return len(obj.data.loop_triangles)
