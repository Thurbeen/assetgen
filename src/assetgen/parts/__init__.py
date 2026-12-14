"""Building blocks for characters written as Blender Python: see STYLE.md and the scaffold in scaffold.py."""

from .clips import clip, humanoid_clips, loop, rest
from .export import export
from .rig import HUMANOID, armature, bind, humanoid_armature
from .shapes import blob, box, cone, cylinder, horn, mirror, other_side, reset, toon, triangles, tube

__all__ = [
    "HUMANOID",
    "armature",
    "bind",
    "blob",
    "box",
    "clip",
    "cone",
    "cylinder",
    "export",
    "horn",
    "humanoid_armature",
    "humanoid_clips",
    "loop",
    "mirror",
    "other_side",
    "reset",
    "rest",
    "toon",
    "triangles",
    "tube",
]
