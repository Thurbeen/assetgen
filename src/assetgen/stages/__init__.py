import sys
import time
import traceback
from pathlib import Path

from .. import asset


def main(stage: str, run) -> None:
    folder = Path(sys.argv[1])
    state = asset.load(folder)
    params = state["params"][stage]
    started = time.monotonic()
    try:
        metrics = run(folder, state, params)
    except BaseException as error:
        asset.record(folder, stage, "failed", {"error": f"{type(error).__name__}: {error}"}, time.monotonic() - started, params)
        traceback.print_exc()
        sys.exit(1)
    asset.record(folder, stage, "done", metrics, time.monotonic() - started, params)
