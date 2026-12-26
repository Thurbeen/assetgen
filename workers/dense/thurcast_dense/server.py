import argparse
import sys
import threading
import time
from dataclasses import replace
from http.server import ThreadingHTTPServer
from pathlib import Path
from typing import Any

from thurcast_klein.contract_check import Contract
from thurcast_klein.gpu import Probe, Reading, Sampler, no_gpu, nvidia_smi, only_kind_of_card
from thurcast_klein.server import SCHEMAS, STAND_IN, Worker, handler_for

from .activity import Activity
from .comfy import OutOfMemory, comfyui, fetch_source
from .contract.job import Job
from .contract.job_result import GpuSample, JobResult
from .job import Machine, folders_of, run_job
from .models import ModelStore
from .patience import Patience, within_the_job
from .room import MOST_AT_ONCE, UNREADABLE, Memory, Room, last_seconds, ram_of_the_container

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
        self._activities: dict[str, Activity] = {}
        self._samplers: dict[str, Sampler] = {}
        self._began: dict[str, float] = {}
        self._first_began: dict[str, float] = {}
        self._counted_until = 0.0
        self._room = Room(machine.memory)
        self._patience = patience

    def running(self, key: str) -> dict[str, Any]:
        activity, sampler = self._activities.get(key), self._samplers.get(key)
        phase = sampler.phase_of(key) if sampler else None
        return {"job_key": key, **({"phase": phase} if phase else {}), **(activity.told() if activity else {})}

    def draw(self, jobs: list[Job]) -> None:
        for job in jobs:
            try:
                result = self._made(job, alone=False)
            except OutOfMemory:
                result = self._made(job, alone=True)
            finally:
                self._first_began.pop(job["job_key"], None)
            self.keep(job, result)

    def _made(self, job: Job, alone: bool) -> JobResult:
        key = job["job_key"]
        folder = self._jobs_dir / key
        kind = f"{job['params'].get('model')} at {job['params'].get('resolution')}"
        with self._room.held(key, kind, alone) as stay:
            began = self._began[key] = time.monotonic()
            elapsed = began - self._first_began.setdefault(key, began)
            limit_seconds = within_the_job(job.get("longest_seconds", self._patience.limit_of(kind)), elapsed)
            sampler = Sampler(self._note_memory, self._sample_seconds)
            activity = Activity(key, folders_of(folder).log)
            self._activities[key], self._samplers[key] = activity, sampler
            sampler.start(key, "load")
            try:
                result = run_job(job, folder, self._contract, self._machine, sampler, activity, stay, limit_seconds)
                sampler.stop()
                samples = self._not_yet_counted(key, sampler.samples_of(key))
            finally:
                sampler.stop()
                del self._activities[key], self._samplers[key], self._began[key]
        if stay.is_complete:
            self._patience.took(kind, stay.seconds)
        return {**result, "gpu_samples": samples} if samples else result

    def _note_memory(self) -> Reading:
        reading = self._probe()
        try:
            self._room.saw(Memory(reading[1], self._machine.ram_in_use_mib()))
        except UNREADABLE:
            self._room.share_no_more()
        return reading

    def _not_yet_counted(self, key: str, samples: list[GpuSample]) -> list[GpuSample]:
        with self._guard:
            began = self._began[key]
            if any(earlier < began for earlier in self._began.copy().values()):
                return []
            now = time.monotonic()
            seconds = now - max(began, self._counted_until)
            self._counted_until = now
        return last_seconds(samples, seconds)


def machine_named(name: str, home: Path, stand_in_options: list[str], stand_in_memory: str) -> tuple[Machine, Probe]:
    models = home / "models"
    models.mkdir(parents=True, exist_ok=True)
    if name == STAND_IN:
        from .stand_in import stand_in

        faked = Machine(lambda: stand_in(stand_in_options), lambda files: None, models, "stand-in/")
        if not stand_in_memory:
            return faked, no_gpu
        needed, whole = (int(mib) for mib in stand_in_memory.split(","))
        return replace(faked, memory=Memory(whole, whole), ram_in_use_mib=lambda: needed), lambda: (0.0, needed)
    source = home / "source"
    machine = Machine(lambda: comfyui(fetch_source(source)), ModelStore(models).fetch, models)
    card, ram = only_kind_of_card(), ram_of_the_container()
    if card is None or ram is None:
        return machine, nvidia_smi
    memory = Memory(card["memory_mib"], ram.whole_mib)
    return replace(machine, memory=memory, ram_in_use_mib=ram.in_use_mib), nvidia_smi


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
    parser.add_argument(
        "--stand-in-memory", default="", help="NEEDED,WHOLE: the MiB of one piece and of the machine, for a test"
    )
    parser.add_argument("--stand-in-mesh-mib", default="0", help="the size of the stand-in's full meshes, for a test")
    options = parser.parse_args(arguments)
    home = options.home or options.jobs_dir / "comfyui"
    faked = ["--fault", options.stand_in_fault, "--mesh-mib", options.stand_in_mesh_mib]
    machine, probe = machine_named(options.model, home, faked, options.stand_in_memory)
    limits = (float(seconds) for seconds in options.stand_in_limits.split(",") if seconds)
    worker = DenseWorker(
        machine, options.jobs_dir, Contract(options.schemas), probe, options.sample_seconds, Patience(*limits)
    )
    for _ in range(MOST_AT_ONCE):
        threading.Thread(target=worker.draw_batches_forever, daemon=True).start()
    server = ThreadingHTTPServer((options.host, options.port), handler_for(worker))
    print(f"listening on http://{options.host}:{server.server_address[1]}", file=sys.stdout, flush=True)
    server.serve_forever()
