from collections.abc import Generator
from contextlib import contextmanager
from dataclasses import dataclass
from typing import Final

import bmesh
import bpy
from mathutils import Vector

from . import scene
from .jobs import JobFolder, Metrics, OperationFailure

BAKED_FILE = "baked.glb"
PART_ATTRIBUTE = "assetsmith_part"
DEFAULT_SIZE = 1024
DEFAULT_MARGIN_PIXELS = 8
CAGE_SHARE_OF_DIAGONAL = 0.02
NORMAL_SPACE: Final = "TANGENT"


@dataclass(frozen=True)
class Channel:
    name: str
    socket: str
    colour_space: str


EMITTED_CHANNELS = (
    Channel("base_color", "Base Color", "sRGB"),
    Channel("roughness", "Roughness", "Non-Color"),
    Channel("metallic", "Metallic", "Non-Color"),
)
NORMAL = Channel("normal", "Normal", "Non-Color")


def loaded(job: JobFolder, param: str) -> tuple[str, list[bpy.types.Object]]:
    name, path = job.only_input(".glb", param)
    before = set(scene.mesh_objects())
    scene.load_glb(path)
    parts = [part for part in scene.mesh_objects() if part not in before]
    if not parts:
        raise OperationFailure(f"the {param} model {name} holds no mesh")
    return name, parts


def require_uvs(name: str, parts: list[bpy.types.Object]) -> None:
    bare = [part.name for part in parts if not scene.mesh_of(part).uv_layers]
    if bare:
        raise OperationFailure(
            f"the low model {name} has no UV set on {', '.join(bare)}: unwrap it first (the uvs stage) so the bake has UVs to land on"
        )


def diagonal(part: bpy.types.Object) -> float:
    corners = [part.matrix_world @ Vector(corner) for corner in part.bound_box]
    lowest = Vector(tuple(min(c[axis] for c in corners) for axis in range(3)))
    highest = Vector(tuple(max(c[axis] for c in corners) for axis in range(3)))
    return float((highest - lowest).length)


def new_image(channel: Channel, size: int) -> bpy.types.Image:
    image = bpy.data.images.new(channel.name, size, size, alpha=True, float_buffer=False)
    image.colorspace_settings.name = channel.colour_space  # type: ignore[assignment]
    image.generated_color = (0.0, 0.0, 0.0, 0.0)  # type: ignore[assignment]
    return image


def principled(material: bpy.types.Material) -> bpy.types.Node:
    surface = output_node(material).inputs["Surface"]
    shader = surface.links[0].from_node if surface.links else None
    if shader is None or shader.type != "BSDF_PRINCIPLED":
        raise OperationFailure(
            f"the high material {material.name} has no Principled BSDF on its output: the bake reads base colour, roughness and metallic from one"
        )
    return shader


def output_node(material: bpy.types.Material) -> bpy.types.Node:
    tree = material.node_tree
    assert tree is not None
    found = next(
        (node for node in tree.nodes if isinstance(node, bpy.types.ShaderNodeOutputMaterial) and node.is_active_output),
        None,
    )
    return found or tree.nodes.new("ShaderNodeOutputMaterial")


def high_materials(parts: list[bpy.types.Object]) -> list[bpy.types.Material]:
    materials: list[bpy.types.Material] = []
    for part in parts:
        if not part.material_slots:
            material = bpy.data.materials.new(f"{part.name}-plain")
            material.use_nodes = True
            scene.mesh_of(part).materials.append(material)
        materials += [slot.material for slot in part.material_slots if slot.material and slot.material not in materials]
    for material in materials:
        material.use_nodes = True
        principled(material)
    return materials


@contextmanager
def emitting(materials: list[bpy.types.Material], channel: Channel) -> Generator[None]:
    restore: list[tuple[bpy.types.Material, bpy.types.NodeSocket | None, bpy.types.Node]] = []
    for material in materials:
        tree = material.node_tree
        assert tree is not None
        surface = output_node(material).inputs["Surface"]
        previous = surface.links[0].from_socket if surface.links else None
        emission = tree.nodes.new("ShaderNodeEmission")
        value = principled(material).inputs[channel.socket]
        colour = emission.inputs["Color"]
        assert isinstance(colour, bpy.types.NodeSocketColor)
        linked = value.links[0].from_socket if value.links else None
        if linked is not None:
            tree.links.new(linked, colour)
        else:
            default = value.default_value  # type: ignore[attr-defined]
            colour.default_value = tuple(default) if value.type == "RGBA" else (default, default, default, 1.0)  # type: ignore[assignment]
        tree.links.new(emission.outputs["Emission"], surface)
        restore.append((material, previous, emission))
    try:
        yield
    finally:
        for material, previous, emission in restore:
            tree = material.node_tree
            assert tree is not None
            if previous is not None:
                tree.links.new(previous, output_node(material).inputs["Surface"])
            tree.nodes.remove(emission)


def image_node(tree: bpy.types.NodeTree, image: bpy.types.Image) -> bpy.types.Node:
    node = tree.nodes.new("ShaderNodeTexImage")
    assert isinstance(node, bpy.types.ShaderNodeTexImage)
    node.image = image
    return node


def tag_parts(parts: list[bpy.types.Object]) -> list[str]:
    for index, part in enumerate(parts):
        mesh = scene.mesh_of(part)
        layer = mesh.attributes.new(PART_ATTRIBUTE, "INT", "FACE")
        assert isinstance(layer, bpy.types.IntAttribute)
        layer.data.foreach_set("value", [index] * len(mesh.polygons))
    return [part.name for part in parts]


def keep_faces_of(part: bpy.types.Object, index: int) -> None:
    mesh = scene.mesh_of(part)
    soup = bmesh.new()
    soup.from_mesh(mesh)
    layer = soup.faces.layers.int[PART_ATTRIBUTE]
    bmesh.ops.delete(soup, geom=[face for face in soup.faces if face[layer] != index], context="FACES")
    soup.to_mesh(mesh)
    soup.free()
    mesh.attributes.remove(mesh.attributes[PART_ATTRIBUTE])


def split_parts(joined: bpy.types.Object, names: list[str]) -> None:
    parts: list[bpy.types.Object] = []
    for index in range(len(names)):
        part = joined.copy()
        assert part is not None
        part.data = scene.mesh_of(joined).copy()
        scene.current().collection.objects.link(part)
        keep_faces_of(part, index)
        parts.append(part)
    bpy.data.objects.remove(joined)
    for part, name in zip(parts, names, strict=True):
        part.name = name


def target_material(
    low: bpy.types.Object, images: dict[str, bpy.types.Image]
) -> tuple[bpy.types.Material, dict[str, bpy.types.Node]]:
    material = bpy.data.materials.new("baked")
    material.use_nodes = True
    tree = material.node_tree
    assert tree is not None
    shader = principled(material)
    nodes = {name: image_node(tree, image) for name, image in images.items()}
    for channel in EMITTED_CHANNELS:
        tree.links.new(nodes[channel.name].outputs["Color"], shader.inputs[channel.socket])
    normal_map = tree.nodes.new("ShaderNodeNormalMap")
    tree.links.new(nodes[NORMAL.name].outputs["Color"], normal_map.inputs["Color"])
    tree.links.new(normal_map.outputs["Normal"], shader.inputs["Normal"])
    mesh = scene.mesh_of(low)
    mesh.materials.clear()
    mesh.materials.append(material)
    return material, nodes


def bake_into(material: bpy.types.Material, node: bpy.types.Node, bake_type: str, cage: float, margin: int) -> None:
    tree = material.node_tree
    assert tree is not None
    tree.nodes.active = node
    bpy.ops.object.bake(
        type=bake_type,  # type: ignore[arg-type]
        use_selected_to_active=True,
        cage_extrusion=cage,
        margin=margin,
        normal_space=NORMAL_SPACE,
        use_clear=False,
    )


def select_for_bake(high: list[bpy.types.Object], low: bpy.types.Object) -> None:
    bpy.ops.object.select_all(action="DESELECT")
    for part in high:
        part.select_set(True)
    low.select_set(True)
    scene.make_active(low)


def run(job: JobFolder) -> Metrics:
    size = job.whole("size", DEFAULT_SIZE, 8)
    margin = job.whole("margin_pixels", DEFAULT_MARGIN_PIXELS, 0)
    scene.reset()
    high_name, high = loaded(job, "high")
    high_triangles = scene.counts()["triangles"]
    low_name, low_parts = loaded(job, "low")
    require_uvs(low_name, low_parts)
    low_names = tag_parts(low_parts)
    low = scene.join(low_parts)
    cage = job.number("cage_extrusion", CAGE_SHARE_OF_DIAGONAL * diagonal(low))
    render = scene.current()
    render.render.engine = "CYCLES"  # type: ignore[assignment]
    render.cycles.device = "CPU"  # type: ignore[attr-defined]
    render.cycles.samples = 1  # type: ignore[attr-defined]
    images = {channel.name: new_image(channel, size) for channel in (*EMITTED_CHANNELS, NORMAL)}
    target, nodes = target_material(low, images)
    materials = high_materials(high)
    select_for_bake(high, low)
    for channel in EMITTED_CHANNELS:
        with emitting(materials, channel):
            bake_into(target, nodes[channel.name], "EMIT", cage, margin)
    bake_into(target, nodes[NORMAL.name], "NORMAL", cage, margin)
    for name, image in images.items():
        image.filepath_raw = str(job.out / f"{name}.png")
        image.file_format = "PNG"
        image.save()
        image.pack()
    for part in high:
        bpy.data.objects.remove(part)
    split_parts(low, low_names)
    scene.export_glb(job.out / BAKED_FILE)
    return {
        "high": high_name,
        "low": low_name,
        "size": size,
        "cage_extrusion": cage,
        "maps": sorted(images),
        "high_triangles": high_triangles,
        "baked": scene.measure(job.out / BAKED_FILE),
    }
