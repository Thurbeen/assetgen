import bpy
import numpy
from mathutils import Color

DISPLAY_GAMMA = 2.2


def picture_behind(socket: bpy.types.NodeSocket) -> bpy.types.ShaderNodeTexImage | None:
    for link in socket.links or ():
        node = link.from_node
        if isinstance(node, bpy.types.ShaderNodeTexImage):
            return node if node.image and node.image.size[0] else None  # type: ignore[index]
        for source in node.inputs if node else ():
            found = picture_behind(source)
            if found:
                return found
    return None


def pixels_of(image: bpy.types.Image) -> numpy.ndarray:
    width, height = image.size[0], image.size[1]  # type: ignore[index]
    pixels: numpy.ndarray = numpy.empty(width * height * 4, dtype=numpy.float32)
    image.pixels.foreach_get(pixels)
    return pixels.reshape(height, width, 4)


def spread_over(pixels: numpy.ndarray, height: int, width: int) -> numpy.ndarray:
    rows = numpy.arange(height) * pixels.shape[0] // height
    columns = numpy.arange(width) * pixels.shape[1] // width
    spread: numpy.ndarray = pixels[rows[:, None], columns]
    return spread


def plain_colour(material: bpy.types.Material) -> numpy.ndarray:
    linear = material.diffuse_color
    shown = Color((linear[0], linear[1], linear[2])).from_scene_linear_to_srgb()  # type: ignore[index]
    return numpy.array([[[shown.r, shown.g, shown.b, 1.0]]], dtype=numpy.float32)


def brighter_of(colour: numpy.ndarray, glow: numpy.ndarray, strength: float) -> bpy.types.Image:
    height, width = (max(sides) for sides in zip(colour.shape[:2], glow.shape[:2], strict=True))
    lit = spread_over(colour, height, width)
    shine = spread_over(glow, height, width)[..., :3] * strength ** (1 / DISPLAY_GAMMA)
    lit[..., :3] = numpy.maximum(lit[..., :3], shine).clip(max=1.0)
    image = bpy.data.images.new("colour and glow", width, height, alpha=True)
    image.pixels.foreach_set(lit.ravel())  # type: ignore[arg-type]
    image.update()
    return image


def is_placed_by_nodes(picture: bpy.types.ShaderNodeTexImage) -> bool:
    return any(socket.is_linked for socket in picture.inputs or ())


def show_in(material: bpy.types.Material) -> None:
    tree = material.node_tree
    shader = next((node for node in tree.nodes if node.type == "BSDF_PRINCIPLED"), None) if tree else None
    if tree is None or shader is None:
        return
    glow = picture_behind(shader.inputs["Emission Color"])
    if glow is None or glow.image is None:
        return
    colour = picture_behind(shader.inputs["Base Color"])
    shown = colour or glow
    tree.nodes.active = shown
    if is_placed_by_nodes(shown) or is_placed_by_nodes(glow):
        return
    strength = shader.inputs["Emission Strength"].default_value  # type: ignore[attr-defined]
    under = pixels_of(colour.image) if colour and colour.image else plain_colour(material)
    shown.image = brighter_of(under, pixels_of(glow.image), strength)


def show_colour_and_glow(parts: list[bpy.types.Object]) -> None:
    for material in {slot.material for part in parts for slot in part.material_slots if slot.material}:
        show_in(material)
