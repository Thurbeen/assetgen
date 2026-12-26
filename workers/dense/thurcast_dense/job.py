import json
import os
import shutil
import subprocess
import time
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any, cast

from PIL import Image, ImageOps
from thurcast_klein.contract_check import Contract
from thurcast_klein.gpu import Sampler

from .activity import Activity
from .comfy import Comfy, ComfyFailed, Command, Folders, OutOfGpuMemory, OutOfMemory, Ran, TookTooLong, started
from .contract.dense_params import DenseJobParams
from .contract.job import Job
from .contract.job_result import JobResult
from .glb import triangles_of
from .graph import TEXTURE_SIDE, Asked, workflow_of
from .models import WrongFile, sha256_of
from .pins import COMFYUI_COMMIT, COMFYUI_VERSION, REPOSITORY_OF, ModelFile, files_of
from .room import Memory, Stay

TOOL_NAME = "dense"
FULL_MESH_FILE = "full_mesh.glb"
TOOL_VERSION = "1.0.0"
ERROR_TAIL_CHARACTERS = 500
OPAQUE = 255
FAULTS = (
    ComfyFailed,
    WrongFile,
    RuntimeError,
    OSError,
    ValueError,
    LookupError,
    TypeError,
    AttributeError,
    subprocess.SubprocessError,
)


class JobRefused(Exception):
    pass


@dataclass(frozen=True)
class Machine:
    command: Callable[[], Command]
    fetch: Callable[[list[ModelFile]], None]
    models: Path
    revision_prefix: str = ""
    memory: Memory | None = None
    ram_in_use_mib: Callable[[], int] = lambda: 0


@dataclass(frozen=True)
class Planned:
    job: Job
    folder: Path
    params: DenseJobParams
    picture: Path
    coarse: Path | None


def plan(job: Job, folder: Path, contract: Contract) -> Planned:
    tool = job["tool"]
    if (tool["name"], tool["version"]) != (TOOL_NAME, TOOL_VERSION):
        raise JobRefused(f"the job pins {tool['name']} {tool['version']} and this worker is {TOOL_NAME} {TOOL_VERSION}")
    problems = contract.problems("dense-params", job["params"])
    if problems:
        raise JobRefused(f"the params break the dense-params schema: {'; '.join(problems)}")
    params = cast(DenseJobParams, job["params"])
    own = REPOSITORY_OF[params["model"]]
    if (params["repository"], params["revision"]) != (own.name, own.revision):
        raise JobRefused(
            f"the job pins {params['repository']} at {params['revision']} and this worker has {own.name} at {own.revision}"
        )
    files: dict[str, Path] = {}
    for name, given in job["inputs"].items():
        path = folder / given["path"]
        actual = sha256_of(path) if path.is_file() else "missing"
        if actual != given["sha256"]:
            raise JobRefused(f"the input {name} is {actual}, the job says {given['sha256']}")
        files[name] = path
    picture = next((path for name, path in files.items() if name.startswith("picture.")), None)
    coarse = next((path for name, path in files.items() if name.endswith("/coarse.glb")), None)
    if picture is None:
        raise JobRefused("the job has no input picture")
    if params["model"] == "direct3d-v3" and coarse is None:
        raise JobRefused("the job refines a mesh and has no input coarse.glb")
    return Planned(job, folder, params, picture, coarse)


def folders_of(job_folder: Path) -> Folders:
    return Folders((job_folder / "comfyui").resolve())


def place_inputs(planned: Planned, folders: Folders) -> bool:
    with Image.open(planned.picture) as opened:
        picture = ImageOps.exif_transpose(opened).convert("RGBA")
    picture.save(folders.picture)
    if planned.coarse is not None and planned.params["model"] == "direct3d-v3":
        shutil.copyfile(planned.coarse, folders.coarse)
    lowest, highest = cast(tuple[int, int], picture.getchannel("A").getextrema())
    return lowest < OPAQUE and highest > 0


def measurement_of(planned: Planned, ran: Ran, out: Path, cut_out: bool, peaks: dict[str, int]) -> dict[str, Any]:
    params = planned.params
    return {
        "model": params["model"],
        "resolution": params["resolution"],
        "seed": params["seed"],
        "picture_was_cut_out": cut_out,
        "full_mesh_triangles": triangles_of(out / FULL_MESH_FILE),
        "mesh_triangles": triangles_of(out / "mesh.glb"),
        **({"texture_side": TEXTURE_SIDE} if params["model"] == "trellis-2" else {}),
        **peaks,
        "seconds": ran.seconds,
        "sampling_seconds": ran.sampling_seconds,
    }


def draw(
    planned: Planned, machine: Machine, sampler: Sampler, activity: Activity, stay: Stay, limit_seconds: float
) -> JobResult:
    job, params = planned.job, planned.params
    key = job["job_key"]
    began = time.monotonic()
    sampler.at(key, "load")
    for needed in files_of(params["model"], params["resolution"]):
        activity.show(f"fetching {needed.name}")
        machine.fetch([needed])
    folders = folders_of(planned.folder)
    folders.prepare()
    folders.models.rmdir()
    folders.models.symlink_to(machine.models.resolve(), target_is_directory=True)
    cut_out = place_inputs(planned, folders)
    flow = workflow_of(Asked(params["model"], params["seed"], params["resolution"], params["triangles"], cut_out))
    activity.show("starting ComfyUI")
    with started(machine.command(), folders) as comfy:
        loaded = time.monotonic()
        sampler.at(key, "compute")
        ran = run_or_say_why(comfy, flow, params, activity, limit_seconds)
    sampler.at(key, "io")
    activity.show("")
    out = planned.folder / job["output_dir"]
    out.mkdir(parents=True, exist_ok=True)
    for name, file in ran.files.items():
        os.replace(file, out / name)
    peak = max((sample["memory_mib"] for sample in sampler.samples_of(key) if sample["phase"] == "compute"), default=0)
    is_its_own_peak = not stay.was_shared
    peaks = {"peak_gpu_memory_mib": peak, "peak_ram_mib": stay.peak.ram_mib} if is_its_own_peak else {}
    measured = measurement_of(planned, ran, out, cut_out, peaks)
    if params.get("leave_full_mesh"):
        (out / FULL_MESH_FILE).unlink()
    (out / "measurement.json").write_text(json.dumps(measured, indent=2))
    own = REPOSITORY_OF[params["model"]]
    return {
        "version": 2,
        "job_key": key,
        "status": "ok",
        "outputs": {path.name: sha256_of(path) for path in sorted(out.iterdir())},
        "metrics": {
            "full_mesh_triangles": measured["full_mesh_triangles"],
            "mesh_triangles": measured["mesh_triangles"],
            **({"peak_vram_mib": peak} if is_its_own_peak else {}),
            "model_load_seconds": round(loaded - began, 3),
            "draw_seconds": round(sum(ran.seconds.values()), 3),
            "seconds": round(time.monotonic() - began, 3),
        },
        "model_revision": f"{machine.revision_prefix}{own.name}@{own.revision}",
        "tool_versions": {"comfyui": f"{COMFYUI_VERSION}+{COMFYUI_COMMIT}"},
    }


def run_or_say_why(comfy: Comfy, flow: Any, params: DenseJobParams, activity: Activity, limit_seconds: float) -> Ran:
    try:
        return comfy.run(flow, activity, limit_seconds)
    except OutOfGpuMemory as full:
        raise OutOfMemory(
            f"the GPU ran out of memory at resolution {params['resolution']} in the step {full}; "
            "nothing was drawn at a lower resolution: queue with a larger GPU or a lower --resolution"
        ) from full


def failed(job: Job, error: str) -> JobResult:
    return {
        "version": 2,
        "job_key": job["job_key"],
        "status": "failed",
        "outputs": {},
        "metrics": {},
        "model_revision": None,
        "tool_versions": {},
        "error": error[-ERROR_TAIL_CHARACTERS:],
    }


def run_job(
    job: Job,
    folder: Path,
    contract: Contract,
    machine: Machine,
    sampler: Sampler,
    activity: Activity,
    stay: Stay,
    limit_seconds: float,
) -> JobResult:
    try:
        result = draw(plan(job, folder, contract), machine, sampler, activity, stay, limit_seconds)
        stay.seconds = float(result["metrics"]["seconds"]) - float(result["metrics"]["model_load_seconds"])
        stay.is_complete = True
        return result
    except JobRefused as refusal:
        return failed(job, str(refusal))
    except OutOfMemory as full:
        if stay.was_shared:
            raise
        return failed(job, str(full))
    except TookTooLong as slow:
        return {**failed(job, str(slow)), "overdue": True}
    except FAULTS as fault:
        return failed(job, str(fault) if isinstance(fault, ComfyFailed) else f"{type(fault).__name__}: {fault}")
    finally:
        shutil.rmtree(folders_of(folder).root, ignore_errors=True)
