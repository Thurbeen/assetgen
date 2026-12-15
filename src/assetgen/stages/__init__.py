import sys
import time
from pathlib import Path

from .. import asset


def main(stage: str, run, prompts=None) -> None:
    folders = [Path(arg) for arg in sys.argv[1:]]
    if prompts and len(folders) > 1:
        prompts([(folder, asset.load(folder)) for folder in folders])
    failed = 0
    for folder in folders:
        try:
            run_one(stage, run, folder)
        except Exception as error:
            if len(folders) == 1:
                raise
            failed += 1
            state = asset.load(folder)
            asset.record(
                folder,
                stage,
                "failed",
                {"error": f"{type(error).__name__}: {error}"[-500:]},
                0.0,
                state["params"][stage],
            )
            print(f"{folder}: {stage} failed: {error}", file=sys.stderr, flush=True)
    if failed:
        raise SystemExit(1)


def run_one(stage: str, run, folder: Path) -> None:
    state = asset.load(folder)
    params = state["params"][stage]
    started = time.monotonic()
    metrics = run(folder, state, params)
    asset.record(folder, stage, "done", metrics, time.monotonic() - started, params)
