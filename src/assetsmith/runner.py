import subprocess
import sys
from pathlib import Path

from . import asset
from .errors import AssetError


def run_stage(folder: Path, stage: str, log=None) -> dict:
    if stage not in asset.STAGES:
        raise AssetError(f"unknown stage {stage!r}; stages: {', '.join(asset.STAGES)}")
    problems = asset.unready_inputs(folder, stage)
    if problems:
        raise AssetError(
            f"stage {stage} cannot run: {'; '.join(problems)}. Run the stages before it first, e.g. `assetsmith asset run {folder} --from <stage>`"
        )
    process = subprocess.Popen(
        [sys.executable, "-m", f"assetsmith.stages.{stage}", str(folder)],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    lines = []
    try:
        for line in process.stdout or []:
            lines.append(line)
            if log:
                log(line)
        process.wait()
    except KeyboardInterrupt:
        process.kill()
        process.wait()
        record_failure(folder, stage, "interrupted", lines)
        raise
    if process.returncode != 0:
        return record_failure(folder, stage, f"exit code {process.returncode}", lines)
    (Path(folder) / f"{stage}.log").write_text("".join(lines))
    return asset.load(folder)


def record_failure(folder: Path, stage: str, cause: str, lines: list[str]) -> dict:
    (Path(folder) / f"{stage}.log").write_text("".join(lines))
    last_words = next((line.strip() for line in reversed(lines) if line.strip()), "")
    state = asset.load(folder)
    return asset.record(
        folder, stage, "failed", {"error": f"{cause}: {last_words[-500:]}"}, 0.0, state["params"][stage]
    )


def run_from(folder: Path, first: str, last: str = "game", log=None) -> tuple[dict, list[str]]:
    ran = []
    for stage in asset.STAGES[asset.STAGES.index(first) : asset.STAGES.index(last) + 1]:
        state = run_stage(folder, stage, log)
        ran.append(stage)
        if state["stages"][stage]["status"] != "done":
            break
    return state, ran
