import json
import re
import shutil
import time
from pathlib import Path

from . import profiles

STAGES = ("concept", "views", "cutout", "shape", "game")
OUTPUTS = {
    "concept": ["concept.png"],
    "views": ["concept_back.png", "concept_left.png", "concept_right.png"],
    "cutout": ["cutout.png", "cutout_back.png", "cutout_left.png", "cutout_right.png"],
    "shape": ["raw.glb", "raw_preview.glb"],
    "game": ["game.glb", "preview_front.png", "preview_three_quarter.png", "preview_side.png", "preview_back.png"],
}
INPUTS = {
    "concept": [],
    "views": ["concept.png"],
    "cutout": ["concept.png"],
    "shape": ["cutout.png"],
    "game": ["raw.glb", "cutout.png"],
}
MANIFEST = "asset.json"


def slug(text: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")[:48] or "asset"


def create(work: Path, name: str, prompt: str, profile: str, overrides: list[str], image: Path | None) -> Path:
    folder = work / slug(name)
    if (folder / MANIFEST).exists():
        raise SystemExit(f"{folder} already exists; pick another name or use `assetgen stage`")
    folder.mkdir(parents=True, exist_ok=True)
    params = profiles.load(profile)
    for text in overrides:
        stage, key, value = profiles.parse_override(text)
        params.setdefault(stage, {})[key] = value
    state = {
        "name": folder.name,
        "prompt": prompt,
        "profile": profile,
        "params": params,
        "stages": {s: {"status": "pending"} for s in STAGES},
    }
    if image:
        shutil.copyfile(image, folder / "source.png")
        state["source_image"] = "source.png"
    save(folder, state)
    return folder


def load(folder: Path) -> dict:
    path = Path(folder) / MANIFEST
    if not path.exists():
        raise SystemExit(f"{folder} holds no {MANIFEST}; create one with `assetgen new`")
    state = json.loads(path.read_text())
    defaults = profiles.load(state["profile"])
    for stage in STAGES:
        state["stages"].setdefault(stage, {"status": "pending"})
        state["params"].setdefault(stage, defaults.get(stage, {}))
    return state


def save(folder: Path, state: dict) -> None:
    path = Path(folder) / MANIFEST
    path.write_text(json.dumps(state, indent=2) + "\n")


def set_params(folder: Path, overrides: list[str]) -> dict:
    state = load(folder)
    for text in overrides:
        stage, key, value = profiles.parse_override(text)
        state["params"].setdefault(stage, {})[key] = value
        mark_stale_from(state, stage)
    save(folder, state)
    return state


def mark_stale_from(state: dict, stage: str) -> None:
    for later in STAGES[STAGES.index(stage) :]:
        if state["stages"][later]["status"] == "done":
            state["stages"][later]["status"] = "stale"


def record(folder: Path, stage: str, status: str, metrics: dict, seconds: float) -> dict:
    state = load(folder)
    following = STAGES[STAGES.index(stage) + 1 :]
    if following:
        mark_stale_from(state, following[0])
    state["stages"][stage] = {
        "status": status,
        "metrics": metrics,
        "seconds": round(seconds, 1),
        "finished": time.strftime("%Y-%m-%dT%H:%M:%S"),
        "params": state["params"].get(stage, {}),
    }
    save(folder, state)
    return state


def adopt(folder: Path, stage: str, files: dict[str, Path]) -> dict:
    for name, source in files.items():
        target = Path(folder) / name
        if Path(source).resolve() != target.resolve():
            shutil.copyfile(source, target)
    return record(folder, stage, "done", {"adopted": sorted(files)}, 0.0)
