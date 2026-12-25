import hashlib
import sys
import time
from collections.abc import Callable
from dataclasses import dataclass, replace
from pathlib import Path
from typing import cast

from PIL import Image

from .contract.job import Job
from .contract.job_result import JobResult
from .contract.klein_params import KleinJobParams
from .contract_check import Contract
from .gpu import Sampler
from .model import DEFAULT_MODEL, VARIANTS, Canvas, Drawing, Model, Variant

TOOL_NAME = "klein"
TOOL_VERSION = "1.0.0"
DEFAULT_VARIANT = "default"
ERROR_TAIL_CHARACTERS = 500
MODEL_FAULTS = (RuntimeError, OSError, ValueError, LookupError, TypeError, AttributeError, ArithmeticError)

Report = Callable[[JobResult], None]


class JobRefused(Exception):
    pass


@dataclass(frozen=True)
class Planned:
    job: Job
    folder: Path
    params: KleinJobParams
    variant_name: str
    variant: Variant

    @property
    def canvas(self) -> Canvas:
        return Canvas(self.params["width"], self.params["height"], self.params["steps"])

    @property
    def prompts(self) -> list[str]:
        return [draw["prompt"] for draw in self.params["draws"]]


def sha256_of(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def plan(job: Job, folder: Path, contract: Contract) -> Planned:
    tool = job["tool"]
    if (tool["name"], tool["version"]) != (TOOL_NAME, TOOL_VERSION):
        raise JobRefused(f"the job pins {tool['name']} {tool['version']} and this worker is {TOOL_NAME} {TOOL_VERSION}")
    problems = contract.problems("klein-params", job["params"])
    if problems:
        raise JobRefused(f"the params break the klein-params schema: {'; '.join(problems)}")
    params = cast(KleinJobParams, job["params"])
    name = params.get("variant", DEFAULT_VARIANT)
    if name not in VARIANTS:
        raise JobRefused(f"the worker declares no variant {name}; it has {', '.join(VARIANTS)}")
    outputs = [draw["output"] for draw in params["draws"]]
    if len(set(outputs)) != len(outputs):
        raise JobRefused("two draws write the same output")
    for reference in {reference for draw in params["draws"] for reference in draw["references"]}:
        given = job["inputs"].get(reference)
        if given is None:
            raise JobRefused(f"a draw names the reference {reference}, which is not an input of the job")
        path = folder / given["path"]
        actual = sha256_of(path) if path.is_file() else "missing"
        if actual != given["sha256"]:
            raise JobRefused(f"the input {reference} is {actual}, the job says {given['sha256']}")
    return Planned(job, folder, params, name, replace(VARIANTS[name], model=params.get("model", DEFAULT_MODEL)))


def failed(job: Job, model: Model, error: str, asked: Variant | None = None) -> JobResult:
    return {
        "version": 2,
        "job_key": job["job_key"],
        "status": "failed",
        "outputs": {},
        "metrics": {},
        "model_revision": model.revision_of(asked.model) if asked and model.holds(asked.model) else None,
        "tool_versions": model.tool_versions(),
        "error": error[-ERROR_TAIL_CHARACTERS:],
    }


def draw_job(model: Model, planned: Planned, sampler: Sampler, jobs_in_batch: int) -> JobResult:
    job, params = planned.job, planned.params
    key = job["job_key"]
    started = time.monotonic()
    sampler.at(key, "io")
    drawings = [
        Drawing(
            draw["prompt"],
            draw.get("seed", params["seed"]),
            tuple(
                Image.open(planned.folder / job["inputs"][name]["path"]).convert("RGB") for name in draw["references"]
            ),
        )
        for draw in params["draws"]
    ]
    sampler.at(key, "load")
    model.load(planned.variant)
    loaded = time.monotonic()
    sampler.at(key, "compute")
    images = model.draw(planned.variant, planned.canvas, drawings)
    drawn = time.monotonic()
    sampler.at(key, "io")
    out = planned.folder / job["output_dir"]
    out.mkdir(parents=True, exist_ok=True)
    outputs: dict[str, str] = {}
    for draw, image in zip(params["draws"], images, strict=True):
        image.save(out / draw["output"])
        outputs[draw["output"]] = sha256_of(out / draw["output"])
    captions = model.captions()
    return {
        "version": 2,
        "job_key": key,
        "status": "ok",
        "outputs": outputs,
        "metrics": {
            "variant": planned.variant_name,
            "draws": len(drawings),
            "jobs_in_batch": jobs_in_batch,
            "model_load_seconds": round(loaded - started, 3),
            "draw_seconds": round(drawn - loaded, 3),
            "seconds": round(time.monotonic() - started, 3),
            "peak_vram_mib": model.peak_vram_mib(),
            **({"captions": captions} if captions else {}),
        },
        "model_revision": model.revision_of(planned.variant.model),
        "tool_versions": model.tool_versions(),
    }


def run_batch(model: Model, jobs: list[tuple[Job, Path]], contract: Contract, sampler: Sampler, report: Report) -> None:
    unreported = {job["job_key"]: job for job, _ in jobs}
    drawing: Planned | None = None

    def answer(result: JobResult) -> None:
        del unreported[result["job_key"]]
        samples = sampler.samples_of(result["job_key"])
        report({**result, "gpu_samples": samples} if samples else result)

    try:
        sampler.start(jobs[0][0]["job_key"], "load")
        ready: list[Planned] = []
        for job, folder in jobs:
            try:
                ready.append(plan(job, folder, contract))
            except JobRefused as refusal:
                answer(failed(job, model, str(refusal)))
        for variant in dict.fromkeys(planned.variant for planned in ready):
            together = [planned for planned in ready if planned.variant == variant]
            sampler.at(together[0].job["job_key"], "load")
            try:
                model.encode(variant, [prompt for planned in together for prompt in planned.prompts])
            except MODEL_FAULTS as fault:
                for planned in together:
                    ready.remove(planned)
                    why = f"encoding the prompts failed: {type(fault).__name__}: {fault}"
                    answer(failed(planned.job, model, why, variant))
        for planned in ready:
            drawing = planned
            try:
                result = draw_job(model, planned, sampler, len(jobs))
            except MODEL_FAULTS as fault:
                result = failed(planned.job, model, f"{type(fault).__name__}: {fault}", planned.variant)
            sampler.at(planned.job["job_key"], "io")
            answer(result)
    finally:
        fault_in_flight = sys.exception()
        try:
            model.release()
        finally:
            sampler.stop()
            for job in list(unreported.values()):
                why = f": {type(fault_in_flight).__name__}: {fault_in_flight}" if fault_in_flight else ""
                asked = drawing.variant if drawing and drawing.job is job else None
                answer(failed(job, model, f"the batch ended before this job was drawn{why}", asked))
