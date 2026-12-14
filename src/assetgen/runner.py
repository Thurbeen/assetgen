import subprocess
import sys
from pathlib import Path

from . import asset


def run_stage(folder: Path, stage: str, log=None) -> dict:
    if stage not in asset.STAGES:
        raise SystemExit(f"unknown stage {stage!r}; stages: {', '.join(asset.STAGES)}")
    missing = [name for name in asset.INPUTS[stage] if not (Path(folder) / name).exists()]
    if missing:
        raise SystemExit(f"stage {stage} needs {', '.join(missing)}: run the stage before it first (`assetgen run {folder}`)")
    process = subprocess.Popen(
        [sys.executable, "-m", f"assetgen.stages.{stage}", str(folder)],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    lines = []
    for line in process.stdout:
        lines.append(line)
        if log:
            log(line)
    process.wait()
    (Path(folder) / f"{stage}.log").write_text("".join(lines))
    return asset.load(folder)


def run_from(folder: Path, first: str, last: str = "game", log=None) -> dict:
    stages = asset.STAGES[asset.STAGES.index(first) : asset.STAGES.index(last) + 1]
    state = asset.load(folder)
    for stage in stages:
        state = run_stage(folder, stage, log)
        if state["stages"][stage]["status"] != "done":
            break
    return state
