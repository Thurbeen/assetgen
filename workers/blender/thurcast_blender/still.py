import math

import bpy
import numpy
from mathutils import Matrix, Vector

from . import render, scene
from .glow import show_colour_and_glow
from .jobs import JobFolder, Metrics, OperationFailure

type Colour = tuple[float, float, float]

PICTURE = "still.png"
DEFAULT_SIZE = 640
FRAME_MARGIN = 1.06
TOWARDS_THE_CAMERA = Vector((0.6, -1.0, 0.35)).normalized()

UP = Vector((0.0, 0.0, 1.0))
TOWARDS_THE_KEY = Vector((2.0, -3.0, 4.0)).normalized()
SKY = (0.888, 0.863, 0.807)
GROUND = (0.0103, 0.0110, 0.0144)
KEY = (1.0, 0.905, 0.791)
SKY_STRENGTH = 2.2
KEY_STRENGTH = 2.4
LIFT_OF_DARK_TONES = 1.6


def camera_turn() -> Matrix:
    return TOWARDS_THE_CAMERA.to_track_quat("Z", "Y").to_matrix()


def reflected(colour: Colour, strength: float) -> Colour:
    red, green, blue = (channel * strength / math.pi for channel in colour)
    return red, green, blue


def above(low: Colour, high: Colour) -> Colour:
    red, green, blue = (top - bottom for bottom, top in zip(low, high, strict=True))
    return red, green, blue


def light_as_the_viewer_does(turn: Matrix) -> None:
    preferences = bpy.context.preferences
    if preferences is None:
        raise RuntimeError("Blender has no preferences")
    system = preferences.system
    ground = reflected(GROUND, SKY_STRENGTH)
    half_of_the_sky = above(ground, reflected(SKY, SKY_STRENGTH))
    lamps = [
        (UP, half_of_the_sky, 1.0),
        (UP, half_of_the_sky, 1.0),
        (TOWARDS_THE_KEY, reflected(KEY, KEY_STRENGTH), 0.0),
    ]
    system.use_studio_light_edit = True
    system.light_ambient = ground
    for light in system.solid_lights:
        light.use = False
    for light, (towards, colour, smooth) in zip(system.solid_lights, lamps, strict=False):
        light.use = True
        light.direction = turn.transposed() @ towards
        light.diffuse_color = colour
        light.specular_color = (0.0, 0.0, 0.0)
        light.smooth = smooth


def has_only_vertex_colours(parts: list[bpy.types.Object]) -> bool:
    has_picture = any(image.type == "IMAGE" for image in bpy.data.images)
    return not has_picture and any(len(scene.mesh_of(part).color_attributes) for part in parts)


def corners_of(part: bpy.types.Object) -> numpy.ndarray:
    mesh = scene.mesh_of(part.evaluated_get(bpy.context.evaluated_depsgraph_get()))
    points = numpy.empty(len(mesh.vertices) * 3, dtype=numpy.float32)
    mesh.vertices.foreach_get("co", points)
    placed = numpy.array(part.matrix_world, dtype=numpy.float64)
    return points.reshape(-1, 3) @ placed[:3, :3].T + placed[:3, 3]


def camera_on(parts: list[bpy.types.Object], turn: Matrix) -> None:
    seen = numpy.concatenate([corners_of(part) for part in parts]) @ numpy.array(turn)
    low, high = seen.min(axis=0), seen.max(axis=0)
    width, height, depth = (float(length) for length in high - low)
    size = max(width, height) * FRAME_MARGIN
    if size == 0:
        raise OperationFailure("the model has no size")
    camera = render.camera_on(size)
    lens = camera.data
    if not isinstance(lens, bpy.types.Camera):
        raise TypeError("the camera has no lens")
    lens.clip_end = depth + size * 2
    across, up = (low + high)[:2] / 2
    camera.location = turn @ Vector((across, up, high[2] + size))
    camera.rotation_euler = turn.to_euler()


def run(job: JobFolder) -> Metrics:
    name, model = job.only_input(".glb", "model")
    size = job.whole("size", DEFAULT_SIZE, 1)
    scene.reset()
    scene.load_glb(model)
    parts = [part for part in scene.mesh_objects() if len(scene.mesh_of(part).vertices)]
    if not parts:
        raise OperationFailure(f"{name} holds no mesh")
    render.require_cpu_drawing()
    render.rest_pose()
    render.studio("workbench", size)
    if has_only_vertex_colours(parts):
        scene.current().display.shading.color_type = "VERTEX"
    scene.current().view_settings.gamma = LIFT_OF_DARK_TONES
    show_colour_and_glow(parts)
    turn = camera_turn()
    light_as_the_viewer_does(turn)
    camera_on(parts, turn)
    picture = job.out / PICTURE
    scene.current().render.filepath = str(picture)
    bpy.ops.render.render(write_still=True)
    return {"model": name, "size": size, "coverage": render.coverage(picture, size)}
