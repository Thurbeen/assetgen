import hashlib
import json
import re
import shutil
import time
from datetime import UTC, datetime
from pathlib import Path

from . import profiles
from .errors import AssetError

STAGES = ("concept", "views", "cutout", "shape", "game")
PRODUCER = {
    "concept.png": "concept",
    "concept_back.png": "views",
    "concept_left.png": "views",
    "concept_right.png": "views",
    "cutout.png": "cutout",
    "cutout_back.png": "cutout",
    "cutout_left.png": "cutout",
    "cutout_right.png": "cutout",
    "raw.glb": "shape",
}
INPUTS = {
    "concept": ([], []),
    "views": (["concept.png"], []),
    "cutout": (["concept.png"], ["concept_back.png", "concept_left.png", "concept_right.png"]),
    "shape": (["cutout.png"], []),
    "game": (["raw.glb", "cutout.png"], ["cutout_back.png", "cutout_left.png", "cutout_right.png"]),
}
MANIFEST = "asset.json"


def slug(text: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")[:48] or "asset"


def create(
    work: Path,
    name: str,
    prompt: str,
    profile: str,
    overrides: list[str],
    image: Path | None,
    project: Path | None = None,
    kind: str | None = None,
) -> Path:
    if (project is None) != (kind is None):
        raise AssetError("--project and --kind go together")
    folder = work / slug(name)
    if (folder / MANIFEST).exists():
        raise AssetError(f"{folder} already exists; pick another name or use `assetsmith asset stage`")
    params = profiles.load(profile)
    for text in overrides:
        stage, key, value = profiles.parse_override(text, params)
        params[stage][key] = value
    folder.mkdir(parents=True, exist_ok=True)
    state = {
        "name": folder.name,
        "prompt": prompt,
        "profile": profile,
        **({"project": str(Path(project).resolve()), "id": name, "kind": kind} if project else {}),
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
        raise AssetError(f"{folder} holds no {MANIFEST}; create one with `assetsmith asset new`")
    state = json.loads(path.read_text())
    defaults = profiles.load(state["profile"])
    for stage in STAGES:
        state["stages"].setdefault(stage, {"status": "pending"})
        params = state["params"].setdefault(stage, {})
        for key, value in defaults.get(stage, {}).items():
            params.setdefault(key, value)
    return state


def save(folder: Path, state: dict) -> None:
    (Path(folder) / MANIFEST).write_text(json.dumps(state, indent=2) + "\n")


def set_params(folder: Path, overrides: list[str]) -> dict:
    state = load(folder)
    params = json.loads(json.dumps(state["params"]))
    for text in overrides:
        stage, key, value = profiles.parse_override(text, params)
        params[stage][key] = value
    return replace_params(folder, params)


def replace_params(folder: Path, params: dict) -> dict:
    state = load(folder)
    if not isinstance(params, dict) or set(params) != set(state["params"]):
        raise AssetError(f"params must be an object with the stages {', '.join(STAGES)}")
    for stage in STAGES:
        if params[stage] != state["params"][stage]:
            mark_stale_from(state, stage)
            break
    state["params"] = params
    save(folder, state)
    return state


CUT_VIEWS = ("front", "back", "left", "right")
RIG_POSE_OF = {
    ("rig_pose.png" if view == "front" else f"rig_pose_{view}.png"): (
        "concept.png" if view == "front" else f"concept_{view}.png"
    )
    for view in CUT_VIEWS
}


def concept_marks(folder: Path) -> dict[str, str]:
    def mark(concept: Path) -> str:
        return hashlib.sha256(concept.read_bytes()).hexdigest() if concept.exists() else ""

    return {rig_pose: mark(Path(folder) / concept) for rig_pose, concept in RIG_POSE_OF.items()}


def add_rig_pose(folder: Path, image: Path, view: str) -> dict:
    if view not in CUT_VIEWS:
        raise AssetError(f"{view}: the cutout cuts {', '.join(CUT_VIEWS)}; a {view} view goes to a runner batch")
    if not Path(image).is_file():
        raise AssetError(f"{image} is not a file")
    target = "rig_pose.png" if view == "front" else f"rig_pose_{view}.png"
    concept = RIG_POSE_OF[target]
    if not (Path(folder) / concept).exists():
        stage = "concept" if view == "front" else "views"
        raise AssetError(f"{concept} is not drawn yet: run the {stage} stage first")
    state = load(folder)
    shutil.copyfile(image, Path(folder) / target)
    state.setdefault("rig_pose", {})[target] = concept_marks(folder)[target]
    mark_stale_from(state, "cutout")
    save(folder, state)
    return state


def mark_stale_from(state: dict, stage: str) -> None:
    for later in STAGES[STAGES.index(stage) :]:
        if state["stages"][later]["status"] == "done":
            state["stages"][later]["status"] = "stale"


def now() -> str:
    return datetime.now(UTC).isoformat(timespec="milliseconds")


def mark_started(folder: Path, stage: str) -> None:
    state = load(folder)
    state["stages"][stage]["started_at"] = now()
    save(folder, state)


def record(folder: Path, stage: str, status: str, metrics: dict, seconds: float, params: dict) -> dict:
    state = load(folder)
    started_at = state["stages"][stage].get("started_at")
    following = STAGES[STAGES.index(stage) + 1 :]
    if following:
        mark_stale_from(state, following[0])
    state["stages"][stage] = {
        "status": status,
        "metrics": metrics,
        "seconds": round(seconds, 1),
        "finished": time.strftime("%Y-%m-%dT%H:%M:%S"),
        "params": params,
        **({"started_at": started_at} if started_at else {}),
        "ended_at": now(),
    }
    if status == "done" and params != state["params"][stage]:
        state["stages"][stage]["status"] = "stale"
    save(folder, state)
    return state


def unready_inputs(folder: Path, stage: str) -> list[str]:
    state = load(folder)
    required, optional = INPUTS[stage]
    problems = [f"{name} is missing" for name in required if not (Path(folder) / name).exists()]
    present = [name for name in required + optional if (Path(folder) / name).exists()]
    for producer in dict.fromkeys(PRODUCER[name] for name in present):
        status = state["stages"][producer]["status"]
        if status != "done":
            problems.append(f"stage {producer} is {status}")
    return problems


def adopt(folder: Path, stage: str, files: dict[str, Path]) -> dict:
    for name, source in files.items():
        target = Path(folder) / name
        if Path(source).resolve() != target.resolve():
            shutil.copyfile(source, target)
    return record(folder, stage, "done", {"adopted": sorted(files)}, 0.0, load(folder)["params"][stage])
