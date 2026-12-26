import argparse
import hashlib
import json
import os
import queue
import re
import shutil
import sys
import threading
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, TypedDict, cast
from urllib.parse import unquote

from .batch import TOOL_NAME, TOOL_VERSION, run_batch
from .contract.job import Job
from .contract.job_result import JobResult
from .contract_check import Contract
from .gpu import Probe, Sampler, no_gpu, nvidia_smi, only_kind_of_card
from .model import VARIANTS, Loads, Model

SCHEMAS = Path(__file__).resolve().parents[3] / "core" / "schemas"
STAND_IN = "stand-in"
FLUX = "flux2-klein-4b"
FLUX_3 = "flux-3-image-klein"
JOBS_PATH = "/jobs/"
OUTPUTS_PART = "/outputs/"
INPUTS_PART = "/inputs/"
INPUTS_DIR = "inputs"
JOB_KEY = re.compile(r"^[0-9a-f]{64}$")
CHUNK_BYTES = 1 << 20
RESULTS_KEPT = 1024


class BatchNote(TypedDict):
    jobs: list[str]
    loads: Loads


class Invalid(Exception):
    pass


class Worker:
    def __init__(self, jobs_dir: Path, contract: Contract, probe: Probe, sample_seconds: float) -> None:
        self._jobs_dir = jobs_dir
        self._contract = contract
        self._probe = probe
        self._device = None if probe is no_gpu else only_kind_of_card()
        self._sample_seconds = sample_seconds
        self._sampler: Sampler | None = None
        self._guard = threading.Lock()
        self._results: dict[str, JobResult | None] = {}
        self._latest: dict[str, Job] = {}
        self._batches: list[BatchNote] = []
        self._waiting: queue.Queue[list[Job]] = queue.Queue()

    def accept(self, documents: object) -> list[str]:
        if not isinstance(documents, list) or not documents:
            raise Invalid("jobs must be a list with at least one job")
        for index, document in enumerate(documents):
            problems = self._contract.problems("job", document)
            if problems:
                raise Invalid(f"job {index} breaks the job schema: {'; '.join(problems)}")
        jobs = cast(list[Job], documents)
        keys = [job["job_key"] for job in jobs]
        if len(set(keys)) != len(keys):
            raise Invalid("two jobs of the batch have the same job_key")
        with self._guard:
            for job in jobs:
                self._results.pop(job["job_key"], None)
                self._results[job["job_key"]] = None
                self._latest[job["job_key"]] = job
            for key in list(self._results)[:-RESULTS_KEPT]:
                if self._results[key] is not None:
                    del self._results[key]
                    del self._latest[key]
        self._waiting.put(jobs)
        return keys

    def result_of(self, key: str) -> tuple[bool, JobResult | None]:
        with self._guard:
            return key in self._results, self._results.get(key)

    def running(self, key: str) -> dict[str, Any]:
        phase = self._sampler.phase_of(key) if self._sampler else None
        return {"job_key": key, **({"phase": phase} if phase else {})}

    def sampler(self) -> Sampler:
        self._sampler = Sampler(self._probe, self._sample_seconds)
        return self._sampler

    def output_of(self, key: str, name: str) -> Path | None:
        with self._guard:
            result = self._results.get(key)
            if result is None or result["status"] != "ok" or name not in result["outputs"]:
                return None
            return self._jobs_dir / key / self._latest[key]["output_dir"] / name

    def forget(self, key: str) -> bool:
        with self._guard:
            if self._results.get(key) is None:
                return False
            del self._results[key]
            del self._latest[key]
        shutil.rmtree(self._jobs_dir / key, ignore_errors=True)
        return True

    def input_path(self, key: str, name: str) -> Path:
        folder = (self._jobs_dir / key / INPUTS_DIR).resolve()
        if not JOB_KEY.match(key) or not name or "\0" in name:
            raise Invalid(f"no input {name} can be kept for the job {key}")
        path = (folder / name).resolve()
        if not path.is_relative_to(folder) or path == folder or path.is_dir():
            raise Invalid(f"no input {name} can be kept for the job {key}")
        return path

    def status(self) -> dict[str, Any]:
        with self._guard:
            return {"batches": list(self._batches), "busy": any(result is None for result in self._results.values())}

    def draw_batches_forever(self) -> None:
        while True:
            jobs = self._waiting.get()
            try:
                self.draw(jobs)
            except Exception as fault:  # noqa: BLE001
                ended = f"the batch ended on {type(fault).__name__}: {fault}"
                print(ended, file=sys.stderr, flush=True)
                self._fail_the_unanswered(jobs, ended)

    def _fail_the_unanswered(self, jobs: list[Job], error: str) -> None:
        with self._guard:
            for job in jobs:
                key = job["job_key"]
                if self._latest.get(key) is job and self._results.get(key) is None:
                    self._results[key] = {
                        "version": 2,
                        "job_key": key,
                        "status": "failed",
                        "outputs": {},
                        "metrics": {},
                        "model_revision": None,
                        "tool_versions": {},
                        "error": error,
                    }

    def declared(self) -> dict[str, Any]:
        return {}

    def draw(self, jobs: list[Job]) -> None:
        raise NotImplementedError

    def keep(self, job: Job, result: JobResult) -> None:
        if self._device is not None:
            result = {**result, "device": self._device}
        problems = self._contract.problems("job-result", result)
        if problems:
            broken = f"the worker built a result that breaks the job-result schema: {'; '.join(problems)}"
            cause = result.get("error")
            overdue = result.get("overdue", False)
            result = {
                "version": 2,
                "job_key": job["job_key"],
                "status": "failed",
                "outputs": {},
                "metrics": {},
                "model_revision": None,
                "tool_versions": {},
                "error": f"{cause} ({broken})" if cause else broken,
            }
            if overdue:
                result["overdue"] = True
        with self._guard:
            if self._latest.get(job["job_key"]) is job:
                self._results[job["job_key"]] = result


class KleinWorker(Worker):
    def __init__(self, model: Model, jobs_dir: Path, contract: Contract, probe: Probe, sample_seconds: float) -> None:
        super().__init__(jobs_dir, contract, probe, sample_seconds)
        self._model = model

    def declared(self) -> dict[str, Any]:
        return declared(self._model)

    def draw(self, jobs: list[Job]) -> None:
        before = self._model.loads()
        sampler = self.sampler()

        posted = {job["job_key"]: job for job in jobs}

        def report(result: JobResult) -> None:
            self.keep(posted[result["job_key"]], result)

        try:
            run_batch(
                self._model, [(job, self._jobs_dir / job["job_key"]) for job in jobs], self._contract, sampler, report
            )
        finally:
            after = self._model.loads()
            note: BatchNote = {
                "jobs": [job["job_key"] for job in jobs],
                "loads": {
                    "encoder": after["encoder"] - before["encoder"],
                    "denoiser": after["denoiser"] - before["denoiser"],
                },
            }
            with self._guard:
                self._batches.append(note)


def declared(model: Model) -> dict[str, Any]:
    return {
        "tool": {"name": TOOL_NAME, "version": TOOL_VERSION},
        "model_revision": model.revision,
        "variants": {name: {"min_vram_mib": variant.min_vram_mib} for name, variant in VARIANTS.items()},
    }


def handler_for(worker: Worker) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            pass

        def _answer(self, status: HTTPStatus, body: object) -> None:
            payload = json.dumps(body).encode()
            self.send_response(status)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def _body(self) -> object:
            try:
                return json.loads(self.rfile.read(int(self.headers.get("content-length", "0"))))
            except ValueError as error:
                raise Invalid(f"the body is not JSON: {error}") from error

        def do_POST(self) -> None:
            try:
                body = self._body()
                if self.path == "/batches":
                    jobs = body.get("jobs") if isinstance(body, dict) else None
                elif self.path == "/jobs":
                    jobs = [body]
                else:
                    return self._answer(HTTPStatus.NOT_FOUND, {"error": f"no such path {self.path}"})
                self._answer(HTTPStatus.ACCEPTED, {"job_keys": worker.accept(jobs)})
            except Invalid as invalid:
                self._answer(HTTPStatus.BAD_REQUEST, {"error": str(invalid)})

        def do_PUT(self) -> None:
            key, inputs, name = self.path.removeprefix(JOBS_PATH).partition(INPUTS_PART)
            if not self.path.startswith(JOBS_PATH) or not inputs:
                return self._answer(HTTPStatus.NOT_FOUND, {"error": f"no such path {self.path}"})
            try:
                path = worker.input_path(key, unquote(name))
                left = int(self.headers.get("content-length", "0"))
                path.parent.mkdir(parents=True, exist_ok=True)
            except (Invalid, ValueError, OSError) as refused:
                return self._answer(HTTPStatus.BAD_REQUEST, {"error": str(refused)})
            part = path.with_name(f"{path.name}.part")
            digest = hashlib.sha256()
            with part.open("wb") as kept:
                while left > 0:
                    chunk = self.rfile.read(min(left, CHUNK_BYTES))
                    if not chunk:
                        break
                    digest.update(chunk)
                    kept.write(chunk)
                    left -= len(chunk)
            if left > 0:
                part.unlink()
                return self._answer(HTTPStatus.BAD_REQUEST, {"error": f"the body ended {left} bytes short"})
            part.replace(path)
            self._answer(HTTPStatus.OK, {"sha256": digest.hexdigest(), "bytes": path.stat().st_size})

        def do_DELETE(self) -> None:
            key = self.path.removeprefix(JOBS_PATH)
            if not self.path.startswith(JOBS_PATH) or not worker.forget(key):
                return self._answer(HTTPStatus.NOT_FOUND, {"error": "no finished job to forget"})
            self._answer(HTTPStatus.OK, {"job_key": key})

        def _send_output(self, path: Path | None) -> None:
            if path is None or not path.is_file():
                return self._answer(HTTPStatus.NOT_FOUND, {"error": "no such output"})
            with path.open("rb") as payload:
                self.send_response(HTTPStatus.OK)
                self.send_header("content-type", "application/octet-stream")
                self.send_header("content-length", str(path.stat().st_size))
                self.end_headers()
                shutil.copyfileobj(payload, self.wfile, CHUNK_BYTES)

        def do_GET(self) -> None:
            if self.path == "/variants":
                return self._answer(HTTPStatus.OK, worker.declared())
            if self.path == "/gpu":
                return self._answer(HTTPStatus.OK, {"pids": [] if worker.status()["busy"] else [os.getpid()]})
            if self.path == "/status":
                return self._answer(HTTPStatus.OK, worker.status())
            if not self.path.startswith(JOBS_PATH):
                return self._answer(HTTPStatus.NOT_FOUND, {"error": f"no such path {self.path}"})
            key, outputs, name = self.path.removeprefix(JOBS_PATH).partition(OUTPUTS_PART)
            if outputs:
                return self._send_output(worker.output_of(key, unquote(name)))
            known, result = worker.result_of(key)
            if not known:
                return self._answer(HTTPStatus.NOT_FOUND, {"error": "no such job"})
            if result is None:
                return self._answer(HTTPStatus.ACCEPTED, worker.running(key))
            self._answer(HTTPStatus.OK, result)

    return Handler


def model_named(name: str) -> tuple[Model, Probe]:
    if name == STAND_IN:
        from .stand_in import StandIn

        return StandIn(), no_gpu
    if name == FLUX_3:
        from .flux3 import Flux3Klein

        return Flux3Klein(name), nvidia_smi
    from .flux import Flux2Klein

    return Flux2Klein(), nvidia_smi


def main(arguments: list[str]) -> None:
    parser = argparse.ArgumentParser(prog="worker.py", description="the klein image worker: draws batches of jobs")
    parser.add_argument("--jobs-dir", type=Path, required=True, help="where the runner's job folders are, by job key")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8188)
    parser.add_argument("--model", choices=[FLUX, FLUX_3, STAND_IN], default=FLUX)
    parser.add_argument("--schemas", type=Path, default=SCHEMAS, help="the folder of the core's JSON Schema files")
    parser.add_argument("--sample-seconds", type=float, default=1.0, help="the time between two GPU samples")
    options = parser.parse_args(arguments)
    model, probe = model_named(options.model)
    worker = KleinWorker(model, options.jobs_dir, Contract(options.schemas), probe, options.sample_seconds)
    threading.Thread(target=worker.draw_batches_forever, daemon=True).start()
    server = ThreadingHTTPServer((options.host, options.port), handler_for(worker))
    print(f"listening on http://{options.host}:{server.server_address[1]}", flush=True)
    server.serve_forever()
