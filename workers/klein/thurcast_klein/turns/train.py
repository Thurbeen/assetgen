import json
import math
import os
import random
import shutil
import subprocess
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Protocol

from PIL import Image, ImageOps

from ..compat import env_var

GPU_USERS = ["--query-compute-apps=pid,used_memory", "--format=csv,noheader,nounits"]
FOREIGN_GPU_MIB = 256
YIELD_CHECK_EVERY = 10
LORA_TARGETS = (
    r".*(attn\.(to_q|to_k|to_v|to_out\.0|add_q_proj|add_k_proj|add_v_proj|to_add_out|to_qkv_mlp_proj)"
    r"|single_transformer_blocks\.\d+\.attn\.to_out)$"
)


@dataclass(frozen=True)
class Pair:
    asset: str
    side: str
    caption: str
    held_out: bool
    source: Path
    target: Path


@dataclass(frozen=True)
class Settings:
    steps: int
    checkpoint_every: int
    rank: int
    learning_rate: float
    resolution: int
    seed: int
    draw_steps: int

    @classmethod
    def of(cls, params: dict[str, Any]) -> "Settings":
        return cls(
            steps=int(params.get("steps", 1500)),
            checkpoint_every=int(params.get("checkpoint_every", 250)),
            rank=int(params.get("rank", 16)),
            learning_rate=float(params.get("learning_rate", 1e-4)),
            resolution=int(params.get("resolution", 512)),
            seed=int(params.get("seed", 0)),
            draw_steps=int(params.get("draw_steps", 28)),
        )


class Yielded(Exception):
    pass


class Trainer(Protocol):
    revision: str

    def tools(self) -> dict[str, str]: ...

    def prepare(self, pairs: list[Pair], shown: Pair, settings: Settings) -> None: ...

    def step(self, index: int) -> float: ...

    def peak_gpu_mib(self) -> int: ...

    def sample(self, pair: Pair, path: Path) -> None: ...

    def save_adapter(self, folder: Path) -> Path: ...

    def save_state(self, folder: Path, step: int) -> None: ...

    def load_state(self, folder: Path) -> int: ...

    def release(self) -> None: ...


class Drawer(Protocol):
    def encode(self, captions: list[str]) -> None: ...

    def draw(self, front: Image.Image, caption: str, seed: int, adapter: Path | None) -> Image.Image: ...

    def release(self) -> None: ...


def foreign_gpu_users(own: int = os.getpid()) -> list[str]:
    try:
        answer = subprocess.run(
            [env_var("NVIDIA_SMI") or "nvidia-smi", *GPU_USERS],
            capture_output=True,
            text=True,
            timeout=10,
            check=True,
        ).stdout
    except (OSError, subprocess.SubprocessError):
        return []
    users = []
    for line in answer.splitlines():
        pid, memory = (part.strip() for part in line.split(","))
        if pid.isdigit() and int(pid) != own and memory.isdigit() and int(memory) >= FOREIGN_GPU_MIB:
            users.append(f"pid {pid} ({memory} MiB)")
    return users


def fitted(image: Image.Image, area: int) -> Image.Image:
    scale = math.sqrt(area * area / (image.width * image.height))
    width, height = (max(16, round(side * scale / 16) * 16) for side in image.size)
    return ImageOps.fit(image.convert("RGB"), (width, height), Image.Resampling.LANCZOS)


@dataclass
class Run:
    trainer: Trainer
    settings: Settings
    state: Path
    on_progress: Callable[[dict[str, Any]], None]
    on_checkpoint: Callable[[int], list[str]]
    may_continue: Callable[[], list[str]] = foreign_gpu_users
    loss: list[list[float]] = field(default_factory=list)
    samples: list[str] = field(default_factory=list)

    def train(self, pairs: list[Pair], shown: Pair) -> None:
        others = self.may_continue()
        if others:
            raise Yielded(f"waiting before loading for another GPU user: {', '.join(others)}")
        random.seed(self.settings.seed)
        self.trainer.prepare(pairs, shown, self.settings)
        start = self.resume()
        window: list[float] = []
        started = time.monotonic()
        for index in range(start, self.settings.steps):
            window.append(self.trainer.step(index))
            done = index + 1
            if done % self.settings.checkpoint_every == 0 or done == self.settings.steps:
                self.loss.append([done, round(sum(window) / len(window), 5)])
                window = []
                self.samples += self.on_checkpoint(done)
                self.keep(done)
            if done % YIELD_CHECK_EVERY == 0 or done == self.settings.steps:
                self.report(done, started)
                others = self.may_continue() if done < self.settings.steps else []
                if others:
                    self.keep(done)
                    raise Yielded(f"paused at step {done} for another GPU user: {', '.join(others)}")

    def keep(self, done: int) -> None:
        staged = self.state.with_name(f".{self.state.name}.partial")
        shutil.rmtree(staged, ignore_errors=True)
        staged.mkdir(parents=True)
        self.trainer.save_state(staged, done)
        journal = {"step": done, "loss": self.loss, "samples": self.samples}
        (staged / "journal.json").write_text(json.dumps(journal))
        if (self.state / "samples").exists():
            shutil.copytree(self.state / "samples", staged / "samples")
        retired = self.state.with_name(f".{self.state.name}.old")
        shutil.rmtree(retired, ignore_errors=True)
        if self.state.exists():
            os.replace(self.state, retired)
        os.replace(staged, self.state)
        shutil.rmtree(retired, ignore_errors=True)

    def report(self, done: int, started: float) -> None:
        self.on_progress(
            {
                "step": done,
                "total": self.settings.steps,
                "unit": "step",
                "message": f"{(time.monotonic() - started) / 60:.1f} min",
                "gpu_memory_mib": self.trainer.peak_gpu_mib(),
                "series": {"loss": self.loss},
                "samples": self.samples[-4:],
            }
        )

    def resume(self) -> int:
        journal = self.state / "journal.json"
        if not journal.exists():
            return 0
        kept = json.loads(journal.read_text())
        self.loss, self.samples = kept["loss"], kept["samples"]
        return self.trainer.load_state(self.state)
