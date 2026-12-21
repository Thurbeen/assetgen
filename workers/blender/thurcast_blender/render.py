import math
from pathlib import Path

import bpy
import gpu
import numpy
from mathutils import Vector

from . import scene
from .jobs import JobFolder, Metrics, OperationFailure

VIEW_TURNS = {"front": 0.0, "left": 90.0, "back": 180.0, "right": 270.0}
SOFTWARE_RENDERERS = ("llvmpipe", "softpipe")
ENGINES = {"workbench": "BLENDER_WORKBENCH", "eevee": "BLENDER_EEVEE"}
DEFAULT_SIZE = 512
DEFAULT_TURNTABLE_FRAMES = 12
FRAME_MARGIN = 1.1
WHITE = (1.0, 1.0, 1.0, 1.0)


def studio(engine: str, size: int) -> None:
    stage = scene.current()
    render = stage.render
    render.engine = ENGINES[engine]  # type: ignore[assignment]
    render.resolution_x = render.resolution_y = size
    render.resolution_percentage = 100
    render.film_transparent = True
    render.image_settings.file_format = "PNG"
    render.image_settings.color_mode = "RGBA"
    render.image_settings.color_depth = "8"
    stage.view_settings.view_transform = "Standard"  # type: ignore[assignment]
    if engine == "workbench":
        shading = stage.display.shading
        shading.light = "STUDIO"
        shading.color_type = "TEXTURE"
    else:
        stage.world = even_light()


def even_light() -> bpy.types.World:
    world = bpy.data.worlds.new("review")
    world.use_nodes = True
    colour = world.node_tree.nodes["Background"].inputs["Color"] if world.node_tree else None
    if not isinstance(colour, bpy.types.NodeSocketColor):
        raise TypeError("a new world has no background colour")
    colour.default_value = WHITE  # type: ignore[assignment]
    return world


def rest_pose() -> None:
    for rig in scene.current().objects:
        if isinstance(rig.data, bpy.types.Armature):
            rig.data.pose_position = "REST"
    scene.update()


def framing(parts: list[bpy.types.Object]) -> tuple[Vector, float]:
    corners = [part.matrix_world @ Vector(corner) for part in parts for corner in part.bound_box]
    low = Vector([min(corner[axis] for corner in corners) for axis in range(3)])
    high = Vector([max(corner[axis] for corner in corners) for axis in range(3)])
    span = high - low
    return (low + high) / 2, max(span.z, math.hypot(span.x, span.y)) * FRAME_MARGIN


def camera_on(size: float) -> bpy.types.Object:
    lens = bpy.data.cameras.new("review")
    lens.type = "ORTHO"
    lens.ortho_scale = size
    lens.clip_start = size / 100
    lens.clip_end = size * 4
    camera = bpy.data.objects.new("review", lens)
    scene.current().collection.objects.link(camera)
    scene.current().camera = camera
    return camera


def shoot(camera: bpy.types.Object, centre: Vector, size: float, turn_degrees: float, picture: Path) -> None:
    turn = math.radians(turn_degrees)
    camera.location = centre + Vector((math.sin(turn), -math.cos(turn), 0.0)) * size * 2
    camera.rotation_euler = (math.radians(90), 0.0, turn)
    scene.current().render.filepath = str(picture)
    bpy.ops.render.render(write_still=True)


def require_cpu_drawing() -> None:
    gpu.init()
    renderer = gpu.platform.renderer_get()
    if not any(software in renderer for software in SOFTWARE_RENDERERS):
        raise OperationFailure(
            f"Blender drew on {renderer}, not on the CPU: start the worker with the software driver, as blenderWorker() does"
        )


def coverage(picture: Path, size: int) -> float:
    image = bpy.data.images.load(str(picture))
    pixels = numpy.empty(size * size * 4, dtype=numpy.float32)
    image.pixels.foreach_get(pixels)
    bpy.data.images.remove(image)
    return round(float((pixels[3::4] > 0).mean()), 4)


def run(job: JobFolder) -> Metrics:
    name, model = job.only_input(".glb", "model")
    engine = job.text("engine", "workbench")
    if engine not in ENGINES:
        raise OperationFailure(f"the param engine is {engine!r}; engines: {', '.join(ENGINES)}")
    size = job.whole("size", DEFAULT_SIZE, 1)
    frames = job.whole("turntable_frames", DEFAULT_TURNTABLE_FRAMES, 0)
    scene.reset()
    scene.load_glb(model)
    parts = scene.mesh_objects()
    if not parts:
        raise OperationFailure(f"{name} holds no mesh")
    require_cpu_drawing()
    rest_pose()
    studio(engine, size)
    centre, span = framing(parts)
    camera = camera_on(span)
    covered = {}
    for view, turn in VIEW_TURNS.items():
        shoot(camera, centre, span, turn, job.out / f"view_{view}.png")
        covered[view] = coverage(job.out / f"view_{view}.png", size)
    for frame in range(frames):
        shoot(camera, centre, span, 360.0 * frame / frames, job.out / f"turntable_{frame:03d}.png")
    return {
        "model": name,
        "engine": engine,
        "renderer": gpu.platform.renderer_get(),
        "size": size,
        "views": list(VIEW_TURNS),
        "turntable_frames": frames,
        "coverage": covered,
    }
