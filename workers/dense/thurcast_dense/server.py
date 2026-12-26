import argparse
import sys
import threading
from http.server import ThreadingHTTPServer
from pathlib import Path
from typing import Any

from thurcast_klein.contract_check import Contract
from thurcast_klein.gpu import Probe, no_gpu, nvidia_smi
from thurcast_klein.server import SCHEMAS, STAND_IN, Worker, handler_for

from .activity import Activity
from .comfy import comfyui, fetch_source
from .contract.job import Job
from .job import Machine, folders_of, run_job
from .models import ModelStore
from .patience import Patience

COMFYUI = "comfyui"
SAMPLE_SECONDS = 1.0


class DenseWorker(Worker):
    def __init__(
        self,
        machine: Machine,
        jobs_dir: Path,
        contract: Contract,
        probe: Probe,
        sample_seconds: float,
        patience: Patience,
    ) -> None:
        super().__init__(jobs_dir, contract, probe, sample_seconds)
        self._machine = machine
        self._activity: Activity | None = None
        self._patience = patience

    def running(self, key: str) -> dict[str, Any]:
        activity = self._activity
        told = activity.told() if activity and activity.job_key == key else {}
        return {**super().running(key), **told}

    def draw(self, jobs: list[Job]) -> None:
        for job in jobs:
            key = job["job_key"]
            folder = self._jobs_dir / key
            kind = f"{job['params'].get('model')} at {job['params'].get('resolution')}"
            limit_seconds = self._patience.limit_of(kind, job.get("longest_seconds"))
            sampler = self.sampler()
            activity = Activity(key, folders_of(folder).log)
            self._activity = activity
            sampler.start(key, "load")
            try:
                result = run_job(job, folder, self._contract, self._machine, sampler, activity, limit_seconds)
            finally:
                sampler.stop()
            if result["status"] == "ok":
                self._patience.took(kind, result["metrics"]["seconds"] - result["metrics"]["model_load_seconds"])
            samples = sampler.samples_of(key)
            self.keep(job, {**result, "gpu_samples": samples} if samples else result)


def machine_named(name: str, home: Path, stand_in_options: list[str]) -> tuple[Machine, Probe]:
    models = home / "models"
    models.mkdir(parents=True, exist_ok=True)
    if name == STAND_IN:
        from .stand_in import stand_in

        return Machine(lambda: stand_in(stand_in_options), lambda files: None, models, "stand-in/"), no_gpu
    source = home / "source"
    return Machine(lambda: comfyui(fetch_source(source)), ModelStore(models).fetch, models), nvidia_smi


def main(arguments: list[str]) -> None:
    parser = argparse.ArgumentParser(prog="worker.py", description="the dense shape worker: a picture in, meshes out")
    parser.add_argument("--jobs-dir", type=Path, required=True, help="where the job folders are, by job key")
    parser.add_argument("--home", type=Path, help="where ComfyUI and the models are kept; beside the jobs when absent")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8188)
    parser.add_argument("--model", choices=[COMFYUI, STAND_IN], default=COMFYUI)
    parser.add_argument("--schemas", type=Path, default=SCHEMAS, help="the folder of the core's JSON Schema files")
    parser.add_argument("--sample-seconds", type=float, default=SAMPLE_SECONDS, help="the time between two GPU samples")
    parser.add_argument("--stand-in-fault", default="", help="NODE=oom, NODE=die, NODE=stall or NODE=slow, for a test")
    parser.add_argument("--stand-in-limits", default="", help="FIRST,SHORTEST: seconds a piece may take, for a test")
    parser.add_argument("--stand-in-mesh-mib", default="0", help="the size of the stand-in's full meshes, for a test")
    options = parser.parse_args(arguments)
    home = options.home or options.jobs_dir / "comfyui"
    faked = ["--fault", options.stand_in_fault, "--mesh-mib", options.stand_in_mesh_mib]
    machine, probe = machine_named(options.model, home, faked)
    limits = (float(seconds) for seconds in options.stand_in_limits.split(",") if seconds)
    worker = DenseWorker(
        machine, options.jobs_dir, Contract(options.schemas), probe, options.sample_seconds, Patience(*limits)
    )
    threading.Thread(target=worker.draw_batches_forever, daemon=True).start()
    server = ThreadingHTTPServer((options.host, options.port), handler_for(worker))
    print(f"listening on http://{options.host}:{server.server_address[1]}", file=sys.stdout, flush=True)
    server.serve_forever()
