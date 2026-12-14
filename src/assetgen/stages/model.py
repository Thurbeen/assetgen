import shutil
import subprocess
import sys
import time
from pathlib import Path

import bpy

from .. import asset, provenance
from . import main


def run(folder: Path, out: Path, state: dict, params: dict) -> dict:
    script = asset.resolve(params["script"], folder, state)
    output = asset.resolve(params["output"], folder, state)
    if not script.exists():
        raise SystemExit(f"model script {script} does not exist; write it or set model.script")
    started, began = time.time(), time.monotonic()
    ran = subprocess.run([sys.executable, str(script), str(folder.resolve())], cwd=out, check=False)
    seconds = time.monotonic() - began
    if ran.returncode != 0:
        raise SystemExit(f"{script} exited with code {ran.returncode}")
    if not output.exists() or output.stat().st_mtime < started - 1:
        raise SystemExit(f"{script} ran but did not write {output}; set model.output to the glb it writes")
    if output != (out / "model.glb").resolve():
        shutil.copyfile(output, out / "model.glb")
    measured = measure(out / "model.glb")
    over = [key for key in ("triangles", "parts") if measured[key] > params[key]]
    return {
        **measured,
        "script": str(script),
        "output": str(output),
        "inputs": {asset.shown(folder, script): provenance.fingerprint(script)},
        "seconds": round(seconds, 1),
        "budget": {key: params[key] for key in ("triangles", "parts")},
        "over_budget": over,
    }


def load_glb(path: Path) -> list[bpy.types.Object]:
    before = set(bpy.context.scene.objects)
    bpy.ops.import_scene.gltf(filepath=str(path))
    imported = [o for o in bpy.context.scene.objects if o not in before]
    for helper in [o for o in imported if any(c.name.startswith("glTF_not_exported") for c in o.users_collection)]:
        imported.remove(helper)
        bpy.data.objects.remove(helper)
    return imported


def measure(path: Path) -> dict:
    bpy.ops.wm.read_factory_settings(use_empty=True)
    objects = load_glb(path)
    meshes = [o for o in objects if o.type == "MESH"]
    for mesh in meshes:
        mesh.data.calc_loop_triangles()
    return {
        "triangles": sum(len(m.data.loop_triangles) for m in meshes),
        "parts": len(meshes),
        "bones": sum(len(o.data.bones) for o in objects if o.type == "ARMATURE"),
        "clips": sorted(action.name for action in bpy.data.actions),
    }


if __name__ == "__main__":
    main("model", run)
