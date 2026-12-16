import json

import bmesh
import bpy
from mathutils import Vector
from mathutils.bvhtree import BVHTree

from . import scene
from .jobs import JobFolder, Metrics, OperationFailure

REPORT_FILE = "intersections.json"
WELD_DISTANCE = 1e-6
THROUGH_DISTANCE = 1e-6

type Triangle = tuple[Vector, Vector, Vector]


def across(one: Vector, other: Vector) -> Vector:
    product = one.cross(other)
    if not isinstance(product, Vector):
        raise TypeError("the cross product of two 3D vectors is a vector")
    return product


def facing(triangle: Triangle) -> Vector:
    return across(triangle[1] - triangle[0], triangle[2] - triangle[0]).normalized()


def span_through(triangle: Triangle, cutter: Triangle, along: Vector) -> tuple[float, float] | None:
    heights = [(corner - cutter[0]).dot(facing(cutter)) for corner in triangle]
    if max(heights) < THROUGH_DISTANCE or min(heights) > -THROUGH_DISTANCE:
        return None
    reached = [
        corner.dot(along) for corner, height in zip(triangle, heights, strict=True) if abs(height) <= THROUGH_DISTANCE
    ]
    for a, b in ((0, 1), (1, 2), (2, 0)):
        if min(heights[a], heights[b]) < -THROUGH_DISTANCE and max(heights[a], heights[b]) > THROUGH_DISTANCE:
            through = triangle[a] + (triangle[b] - triangle[a]) * (heights[a] / (heights[a] - heights[b]))
            reached.append(through.dot(along))
    return min(reached), max(reached)


def cross(one: Triangle, other: Triangle) -> bool:
    common_line = across(facing(one), facing(other))
    if common_line.length_squared == 0.0:
        return False
    along = common_line.normalized()
    first, second = span_through(one, other, along), span_through(other, one, along)
    return (
        first is not None
        and second is not None
        and min(first[1], second[1]) - max(first[0], second[0]) > THROUGH_DISTANCE
    )


def self_intersections(part: bpy.types.Object) -> int:
    soup = bmesh.new()
    soup.from_mesh(scene.mesh_of(part))
    bmesh.ops.remove_doubles(soup, verts=soup.verts[:], dist=WELD_DISTANCE)
    bmesh.ops.triangulate(soup, faces=soup.faces[:])
    soup.faces.ensure_lookup_table()
    tree = BVHTree.FromBMesh(soup, epsilon=0.0)
    indices = [{vertex.index for vertex in face.verts} for face in soup.faces]
    corners: list[Triangle] = [
        (face.verts[0].co.copy(), face.verts[1].co.copy(), face.verts[2].co.copy()) for face in soup.faces
    ]
    soup.free()
    return sum(
        1 for a, b in tree.overlap(tree) if a < b and not indices[a] & indices[b] and cross(corners[a], corners[b])
    )


def run(job: JobFolder) -> Metrics:
    name, model = job.only_input(".glb", "model")
    scene.reset()
    scene.load_glb(model)
    parts = scene.mesh_objects()
    if not parts:
        raise OperationFailure(f"{name} holds no mesh")
    per_part = {part.name: self_intersections(part) for part in parts}
    report: Metrics = {"self_intersections": sum(per_part.values()), "parts": per_part}
    (job.out / REPORT_FILE).write_text(json.dumps(report, indent=1))
    return {"model": name, **report}
