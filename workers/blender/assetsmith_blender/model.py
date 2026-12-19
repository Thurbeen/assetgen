import os
import runpy
import sys
import traceback
from pathlib import Path

from . import scene
from .jobs import JobFolder, Metrics, OperationFailure

MODEL_OUT_ENV = "ASSETSMITH_MODEL_OUT"
EXPORTED_BY_THE_WORKER = "model.glb"


def run_script(job: JobFolder) -> str:
    name, script = job.only_input(".py", "script")
    os.environ[job.text("out_env", MODEL_OUT_ENV)] = str(job.out)
    sys.path.insert(0, str(script.parent))
    try:
        runpy.run_path(str(script), run_name="__main__")
    except SystemExit as ending:
        if ending.code not in (None, 0):
            raise OperationFailure(f"the model script {name} exited with {ending.code}") from ending
    except Exception as error:
        traceback.print_exc()
        raise OperationFailure(
            f"the model script {name} raised {type(error).__name__}: {error} ({where(error)})"
        ) from error
    finally:
        sys.path.remove(str(script.parent))
    return name


def where(error: Exception) -> str:
    if isinstance(error, SyntaxError) and error.filename:
        return f"{Path(error.filename).name} line {error.lineno}"
    frames = traceback.extract_tb(error.__traceback__)
    return f"{Path(frames[-1].filename).name} line {frames[-1].lineno}" if frames else "no line known"


def run(job: JobFolder) -> Metrics:
    scene.reset()
    name = run_script(job)
    if not any(job.out.rglob("*.glb")):
        if not scene.mesh_objects():
            raise OperationFailure(f"the model script {name} built no mesh and wrote no glb")
        scene.export_glb(job.out / EXPORTED_BY_THE_WORKER)
    models = {path.relative_to(job.out).as_posix(): scene.measure(path) for path in sorted(job.out.rglob("*.glb"))}
    without_mesh = [file for file, counted in models.items() if counted["parts"] == 0]
    if without_mesh:
        raise OperationFailure(f"the model script {name} wrote a glb that holds no mesh: {', '.join(without_mesh)}")
    return {"script": name, "models": models}
