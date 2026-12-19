import json
import os
import shutil
import sys
import time
from pathlib import Path
from typing import Any

from ..compat import env_var
from .dataset import TurnProfile, build
from .evaluate import evaluate, verdict
from .jobs import JobFolder, sha256_of
from .train import Drawer, Pair, Run, Settings, Trainer, Yielded

DATASET_PREFIX = "turn-dataset/"


def main(argv: list[str]) -> int:
    folder = JobFolder(Path(argv[0]).resolve())
    try:
        if folder.job["stage"] == "turn-dataset":
            dataset(folder)
        else:
            train(folder)
    except Yielded as paused:
        folder.fail(str(paused))
        return 1
    return 0


def dataset(folder: JobFolder) -> None:
    params = folder.params
    metrics = build(
        store=Path(params["store"]).expanduser(),
        approvals=Path(params["approvals"]).expanduser(),
        profile=TurnProfile.of(params["profile"]),
        held_out=set(params.get("held_out", [])),
        evaluate=list(params.get("evaluate", [])),
        out=folder.out,
        synthetic=list(params.get("synthetic", [])),
    )
    folder.finish(metrics, None, {})


def models(name: str, draw_steps: int) -> tuple[Trainer, Drawer]:
    if name == "stand-in":
        from .stand_in import StandInDrawer, StandInTrainer

        return StandInTrainer(), StandInDrawer()
    from .klein import KleinDrawer, KleinTrainer

    return KleinTrainer(), KleinDrawer(draw_steps)


def train(folder: JobFolder) -> None:
    params, started = folder.params, time.monotonic()
    settings = Settings.of(params)
    files = folder.inputs_under(DATASET_PREFIX)
    root = files["pairs.json"].parent
    pairs = [
        Pair(
            asset=pair["asset"],
            side=pair["side"],
            caption=pair["caption"],
            held_out=pair["held_out"],
            source=root / pair["source"],
            target=root / pair["target"],
        )
        for pair in json.loads(files["pairs.json"].read_text())
    ]
    trained = [pair for pair in pairs if not pair.held_out]
    held_out = [pair for pair in pairs if pair.held_out]
    if not trained:
        raise ValueError("the dataset has no pair to train on: every pair is held out, or there is none")
    shown = (held_out or trained)[0]
    trainer, drawer = models(params.get("model", "klein-base-4b"), settings.draw_steps)

    state = Path(env_var("TURNS_STATE") or Path.home() / ".cache" / "assetsmith" / "turns")
    state = state / folder.job["job_key"]
    samples = folder.out / "samples"
    if (state / "samples").exists():
        shutil.copytree(state / "samples", samples, dirs_exist_ok=True)

    def checkpoint(step: int) -> list[str]:
        sample = samples / f"step-{step:05d}.png"
        trainer.sample(shown, sample)
        (state / "samples").mkdir(parents=True, exist_ok=True)
        shutil.copyfile(sample, state / "samples" / sample.name)
        return [sample.relative_to(folder.root).as_posix()]

    run = Run(trainer, settings, state, folder.progress, checkpoint)
    run.train(trained, shown)
    adapter = folder.out / "adapter.safetensors"
    staging = folder.out / ".adapter.partial"
    shutil.rmtree(staging, ignore_errors=True)
    staging.mkdir(parents=True)
    os.replace(trainer.save_adapter(staging), adapter)
    shutil.rmtree(staging)
    peak = trainer.peak_gpu_mib()
    trainer.release()
    trained_seconds = round(time.monotonic() - started)
    evaluation = evaluate(
        drawer,
        held_out,
        json.loads(files["evaluate.json"].read_text()),
        root,
        adapter,
        settings.seed,
        folder.out / "eval",
    )
    drawer.release()
    metrics: dict[str, Any] = {
        "settings": vars(settings),
        "dataset": {
            "files": [
                {
                    "path": f"{DATASET_PREFIX}{name}",
                    "sha256": sha256_of(path),
                    "held_out": held(name, held_out),
                    "synthetic": name.startswith("synthetic/"),
                }
                for name, path in sorted(files.items())
            ]
        },
        "series": {"loss": run.loss},
        "evaluation": evaluation,
        "verdict": verdict(evaluation),
        "adapter_sha256": sha256_of(adapter),
        "peak_gpu_mib": peak,
        "train_seconds": trained_seconds,
        "seconds": round(time.monotonic() - started),
    }
    folder.finish(metrics, trainer.revision, trainer.tools())
    shutil.rmtree(state, ignore_errors=True)


def held(name: str, held_out: list[Pair]) -> bool:
    return any(name.startswith(f"pairs/{pair.asset}/") for pair in held_out)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
