import platform
import traceback
from collections.abc import Callable
from pathlib import Path

import bpy

from . import bake, intersections, model, render, rig, still, unwrap
from .contract.job_result import JobResult
from .jobs import Checked, JobFolder, Metrics, OperationFailure, hashed_outputs, read_job, write_result

OPERATIONS: dict[str, Callable[[JobFolder], Metrics | Checked]] = {
    "model": model.run,
    "render": render.run,
    "still": still.run,
    "unwrap": unwrap.run,
    "intersections": intersections.run,
    "bake": bake.run,
    "rig": rig.run,
}


def require_pinned_blender(job: JobFolder) -> None:
    tool = job.job["tool"]
    if tool["version"] != bpy.app.version_string:
        raise OperationFailure(
            f"the job pins {tool['name']} {tool['version']} and this is Blender {bpy.app.version_string}"
        )


def operation_of(job: JobFolder) -> Callable[[JobFolder], Metrics | Checked]:
    name = job.job["params"].get("operation")
    if not isinstance(name, str) or name not in OPERATIONS:
        raise OperationFailure(f"the param operation is {name!r}; operations: {', '.join(OPERATIONS)}")
    return OPERATIONS[name]


def main(arguments: list[str]) -> None:
    if len(arguments) != 1:
        raise SystemExit("usage: blender --background --python worker.py -- JOB")
    job = read_job(Path(arguments[0]).resolve())
    result: JobResult = {
        "version": 2,
        "job_key": job.job["job_key"],
        "status": "ok",
        "outputs": {},
        "metrics": {},
        "model_revision": None,
        "tool_versions": {"blender": bpy.app.version_string, "python": platform.python_version()},
    }
    try:
        require_pinned_blender(job)
        run = operation_of(job)
        job.out.mkdir(parents=True, exist_ok=True)
        outcome = run(job)
        if isinstance(outcome, Checked):
            result["metrics"], result["checks"] = outcome.metrics, outcome.checks
        else:
            result["metrics"] = outcome
        result["outputs"] = hashed_outputs(job.out)
    except OperationFailure as failure:
        result["status"] = "failed"
        result["error"] = str(failure)
    except Exception as error:  # noqa: BLE001
        traceback.print_exc()
        result["status"] = "failed"
        result["error"] = f"the {job.job['params'].get('operation')} operation broke: {type(error).__name__}: {error}"
    write_result(job.folder, result)
