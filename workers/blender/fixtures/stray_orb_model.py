import runpy
from pathlib import Path

import bpy

runpy.run_path(str(Path(__file__).with_name("textured.py")))
for part in bpy.data.objects:
    part.location.z += 10.0
