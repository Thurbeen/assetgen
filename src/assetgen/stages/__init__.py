import sys
import time
from pathlib import Path

from .. import asset


def main(stage: str, run) -> None:
    folder = Path(sys.argv[1])
    state = asset.load(folder)
    params = state["params"][stage]
    started = time.monotonic()
    metrics = run(folder, asset.stage_dir(folder, stage), state, params)
    asset.record(folder, stage, "done", metrics, time.monotonic() - started, params)
