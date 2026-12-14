import shutil
import subprocess
import sys
from pathlib import Path

from . import asset, provenance
from .errors import AssetError


def run_stage(folder: Path, stage: str, log=None) -> dict:
    state = asset.load(folder)
    if stage not in asset.stages(state):
        raise AssetError(
            f"stage {stage!r} is not on the {state['route']} route; its stages: {', '.join(asset.stages(state))}"
        )
    problems = asset.unready_inputs(folder, stage)
    if problems:
        raise AssetError(
            f"stage {stage} cannot run: {'; '.join(problems)}. Run the stages before it first, e.g. `assetgen run {folder} --from <stage>`"
        )
    clear_own_files(folder, stage, state)
    process = subprocess.Popen(
        [sys.executable, "-m", f"assetgen.stages.{stage}", str(folder)],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    lines = []
    try:
        for line in process.stdout:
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
    log_path(folder, stage).write_text("".join(lines))
    return asset.seal(folder, stage)


def log_path(folder: Path, stage: str) -> Path:
    return asset.stage_dir(folder, stage) / f"{stage}.log"


def clear_own_files(folder: Path, stage: str, state: dict) -> Path:
    out = asset.stage_dir(folder, stage)
    own = state["stages"][stage].get("files", {})
    present = [p for p in out.rglob("*") if p.is_symlink() or not p.is_dir()] if out.exists() else []
    foreign = sorted(p.relative_to(folder).as_posix() for p in present if not written_by_assetgen(folder, p, own))
    if foreign:
        raise AssetError(
            f"stage {stage} would overwrite files assetgen did not write or that changed since it wrote them: {', '.join(foreign)}. "
            "Move them out of the stage folder, or use another asset folder"
        )
    shutil.rmtree(out, ignore_errors=True)
    out.mkdir(parents=True)
    return out


def written_by_assetgen(folder: Path, file: Path, own: dict[str, str]) -> bool:
    name = file.relative_to(folder).as_posix()
    return name in own and not file.is_symlink() and provenance.sha256(file) == own[name]


def record_failure(folder: Path, stage: str, cause: str, lines: list[str]) -> dict:
    log_path(folder, stage).write_text("".join(lines))
    last_words = next((line.strip() for line in reversed(lines) if line.strip()), "")
    state = asset.load(folder)
    asset.record(folder, stage, "failed", {"error": f"{cause}: {last_words[-500:]}"}, 0.0, state["params"][stage])
    return asset.seal(folder, stage)


def run_from(folder: Path, first: str, last: str | None = None, log=None) -> tuple[dict, list[str]]:
    order = asset.stages(asset.load(folder))
    for stage in (first, last):
        if stage and stage not in order:
            raise AssetError(f"stage {stage!r} is not on this asset's route; its stages: {', '.join(order)}")
    ran = []
    for stage in order[order.index(first) : order.index(last or order[-1]) + 1]:
        state = run_stage(folder, stage, log)
        ran.append(stage)
        if state["stages"][stage]["status"] != "done":
            break
    return state, ran
