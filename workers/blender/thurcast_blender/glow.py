import bpy
import numpy

DISPLAY_GAMMA = 2.2
MOST_PIXELS_A_SIDE = 2048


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


def as_shown(linear: numpy.ndarray) -> numpy.ndarray:
    low = linear * 12.92
    high = 1.055 * numpy.maximum(linear, 0.0031308) ** (1 / 2.4) - 0.055
    shown: numpy.ndarray = numpy.where(linear <= 0.0031308, low, high)
    return shown


def sides_of(image: bpy.types.Image) -> tuple[int, int]:
    return image.size[1], image.size[0]  # type: ignore[index]


def pixels_of(image: bpy.types.Image, height: int, width: int) -> numpy.ndarray:
    stored_height, stored_width = sides_of(image)
    stored: numpy.ndarray = numpy.empty(stored_height * stored_width * 4, dtype=numpy.float32)
    image.pixels.foreach_get(stored)
    rows = numpy.arange(height) * stored_height // height
    columns = numpy.arange(width) * stored_width // width
    pixels: numpy.ndarray = stored.reshape(stored_height, stored_width, 4)[rows[:, None], columns]
    if image.is_float:
        pixels[..., :3] = as_shown(pixels[..., :3])
    return pixels


def plain_pixels(material: bpy.types.Material, height: int, width: int) -> numpy.ndarray:
    linear = material.diffuse_color
    pixels: numpy.ndarray = numpy.ones((height, width, 4), dtype=numpy.float32)
    pixels[..., :3] = as_shown(numpy.array([linear[0], linear[1], linear[2]]))  # type: ignore[index]
    return pixels


def picture_of(pixels: numpy.ndarray) -> bpy.types.Image:
    height, width = pixels.shape[:2]
    image = bpy.data.images.new("colour and glow", width, height, alpha=True)
    image.alpha_mode = "CHANNEL_PACKED"
    image.pixels.foreach_set(pixels.ravel())  # type: ignore[arg-type]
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
    canvas = colour or glow
    tree.nodes.active = canvas
    pictures = [node.image for node in (colour, glow) if node and node.image]
    height, width = (min(max(sides), MOST_PIXELS_A_SIDE) for sides in zip(*map(sides_of, pictures), strict=True))
    can_overlay = not (is_placed_by_nodes(canvas) or is_placed_by_nodes(glow))
    if colour and not can_overlay:
        return
    lit = pixels_of(colour.image, height, width) if colour and colour.image else plain_pixels(material, height, width)
    if can_overlay:
        strength = shader.inputs["Emission Strength"].default_value  # type: ignore[attr-defined]
        shine = pixels_of(glow.image, height, width)[..., :3] * strength ** (1 / DISPLAY_GAMMA)
        lit[..., :3] = numpy.maximum(lit[..., :3], shine).clip(max=1.0)
    canvas.image = picture_of(lit)


def show_colour_and_glow(parts: list[bpy.types.Object]) -> None:
    for material in {slot.material for part in parts for slot in part.material_slots if slot.material}:
        show_in(material)
