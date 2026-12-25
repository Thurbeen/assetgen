import subprocess
import threading
import time
from collections.abc import Callable
from typing import Literal

from .contract.job_result import Device, GpuSample

type Phase = Literal["load", "compute", "io"]
Reading = tuple[float, int]
Probe = Callable[[], Reading]

NVIDIA_SMI = ["nvidia-smi", "--query-gpu=utilization.gpu,memory.used", "--format=csv,noheader,nounits"]
NVIDIA_SMI_CARDS = ["nvidia-smi", "--query-gpu=memory.total,name", "--format=csv,noheader,nounits"]
PROBE_TIMEOUT_SECONDS = 5
SHORTEST_SAMPLE_SECONDS = 0.001


def no_gpu() -> Reading:
    return 0.0, 0


def nvidia_smi() -> Reading:
    try:
        answer = subprocess.run(NVIDIA_SMI, capture_output=True, text=True, timeout=PROBE_TIMEOUT_SECONDS, check=True)
        utilisation, memory = answer.stdout.splitlines()[0].split(",")
        return float(utilisation), int(memory)
    except (OSError, subprocess.SubprocessError, ValueError, IndexError):
        return no_gpu()


def only_kind_of_card() -> Device | None:
    try:
        answer = subprocess.run(
            NVIDIA_SMI_CARDS, capture_output=True, text=True, timeout=PROBE_TIMEOUT_SECONDS, check=True
        )
        (card,) = set(answer.stdout.splitlines())
        memory, name = card.split(",")
        return {"name": name.strip(), "memory_mib": int(memory)}
    except (OSError, subprocess.SubprocessError, ValueError):
        return None


class Sampler:
    def __init__(self, probe: Probe, interval_seconds: float) -> None:
        self._probe = probe
        self._interval = interval_seconds
        self._guard = threading.Lock()
        self._stopped = threading.Event()
        self._samples: dict[str, list[GpuSample]] = {}
        self._job = ""
        self._phase: Phase = "load"
        self._since = time.monotonic()
        self._reading = probe()
        self._thread = threading.Thread(target=self._sample_until_stopped, daemon=True)

    def start(self, job_key: str, phase: Phase) -> None:
        self._job, self._phase, self._since = job_key, phase, time.monotonic()
        self._thread.start()

    def at(self, job_key: str, phase: Phase) -> None:
        with self._guard:
            self._close_sample()
            self._job, self._phase = job_key, phase

    def phase_of(self, job_key: str) -> Phase | None:
        with self._guard:
            return self._phase if self._job == job_key else None

    def stop(self) -> None:
        self._stopped.set()
        self._thread.join()
        with self._guard:
            self._close_sample()

    def samples_of(self, job_key: str) -> list[GpuSample]:
        with self._guard:
            return list(self._samples.get(job_key, []))

    def _sample_until_stopped(self) -> None:
        while not self._stopped.wait(self._interval):
            reading = self._probe()
            with self._guard:
                self._reading = reading
                self._close_sample()

    def _close_sample(self) -> None:
        now = time.monotonic()
        seconds = round(now - self._since, 3)
        if seconds < SHORTEST_SAMPLE_SECONDS:
            return
        utilisation, memory = self._reading
        sample: GpuSample = {"seconds": seconds, "util": utilisation, "memory_mib": memory, "phase": self._phase}
        self._samples.setdefault(self._job, []).append(sample)
        self._since = now
