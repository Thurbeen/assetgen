import json
import os
import re
import shutil
import time
import tomllib
from importlib import resources
from pathlib import Path

from . import profiles, provenance
from .errors import AssetError

ROUTES = {
    "image": ("concept", "views", "cutout", "shape", "game"),
    "code": ("concept", "model", "review"),
}
STAGES = tuple(dict.fromkeys(stage for route in ROUTES.values() for stage in route))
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
    "game.glb": "game",
    "model.glb": "model",
}
INPUTS = {
    "concept": ([], []),
    "views": (["concept.png"], []),
    "cutout": (["concept.png"], ["concept_back.png", "concept_left.png", "concept_right.png"]),
    "shape": (["cutout.png"], []),
    "game": (["raw.glb", "cutout.png"], ["cutout_back.png", "cutout_left.png", "cutout_right.png"]),
    "model": ([], []),
    "review": (["model.glb"], []),
}
RESOLVES_PATHS = ("model", "review")
MANIFEST = "asset.json"
LIFTED = ("model", "revision", "inputs")


def data_root() -> Path:
    if os.environ.get("ASSETGEN_DATA"):
        return Path(os.environ["ASSETGEN_DATA"])
    return Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local" / "share") / "assetgen"


def config_path() -> Path:
    if os.environ.get("ASSETGEN_CONFIG"):
        return Path(os.environ["ASSETGEN_CONFIG"])
    return Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config") / "assetgen" / "config.toml"


def configured_roots() -> dict[str, Path]:
    path = config_path()
    try:
        projects = tomllib.loads(path.read_text()).get("projects", {}) if path.is_file() else {}
    except tomllib.TOMLDecodeError as error:
        raise AssetError(f"{path} is not valid TOML: {error}") from error
    return {name: Path(info["root"]).expanduser() for name, info in projects.items() if info.get("root")}


def project_dir(project: str, root: Path | None = None) -> Path:
    if root:
        return root / project
    return configured_roots().get(project) or data_root() / project


def project_dirs(root: Path | None = None) -> dict[str, Path]:
    base = root or data_root()
    found = {p.name: p for p in sorted(base.iterdir()) if p.is_dir()} if base.is_dir() else {}
    return found if root else found | configured_roots()


def catalogue(root: Path | None = None) -> dict[str, Path]:
    return {
        f"{project}/{manifest.parent.name}": manifest.parent
        for project, folder in project_dirs(root).items()
        for manifest in sorted(folder.glob(f"*/{MANIFEST}"))
    }


def find(target: Path, root: Path | None = None) -> Path:
    if (target / MANIFEST).is_file():
        return target
    matches = {key: folder for key, folder in catalogue(root).items() if str(target) in (key, key.split("/")[1])}
    if not matches:
        raise AssetError(f"{target} is neither an asset folder nor a catalogued asset")
    if len(matches) > 1:
        found = ", ".join(f"{key} ({folder})" for key, folder in matches.items())
        raise AssetError(f"{target} is ambiguous; name one of: {found}")
    return next(iter(matches.values()))


def path(folder: Path, name: str) -> Path:
    return Path(folder) / PRODUCER[name] / name


def stage_dir(folder: Path, stage: str) -> Path:
    return Path(folder) / stage


def slug(text: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")[:48] or "asset"


def create(
    root: Path | None,
    name: str,
    prompt: str,
    profile: str,
    overrides: list[str],
    image: Path | None,
    route: str = "image",
    project: str | None = None,
) -> Path:
    params = profiles.load(profile)
    for text in overrides:
        stage, key, value = profiles.parse_override(text, params)
        params[stage][key] = value
    project = slug(project or params["store"]["project"])
    folder = project_dir(project, root) / slug(name)
    if (folder / MANIFEST).exists():
        raise AssetError(f"{folder} already exists; pick another name or use `assetgen stage`")
    if folder.is_dir() and any(folder.iterdir()):
        raise AssetError(f"{folder} already holds files that are not an asset; pick another name or move them")
    folder.mkdir(parents=True, exist_ok=True)
    state = {
        "name": folder.name,
        "project": project,
        "prompt": prompt,
        "profile": profile,
        "route": route,
        "params": params,
        "stages": {s: {"status": "pending"} for s in ROUTES[route]},
        "provenance": provenance.environment(),
    }
    if image:
        shutil.copyfile(image, folder / "source.png")
        state["source_image"] = "source.png"
        state["files"] = {"source.png": provenance.sha256(folder / "source.png")}
    if route == "code":
        (folder / "model.py").write_text((resources.files("assetgen.parts") / "scaffold.py").read_text())
    save(folder, state)
    return folder


def stages(state: dict) -> tuple[str, ...]:
    return ROUTES[state["route"]]


def resolve(template: str, folder: Path, state: dict) -> Path:
    folder = Path(folder).resolve()
    values = {"asset": str(folder), "name": state["name"], **state["params"].get("paths", {})}
    missing = [key for key in re.findall(r"{(\w+)}", template) if not values.get(key)]
    if missing:
        raise AssetError(
            f"{template!r} needs {', '.join(missing)}; set it with "
            + " ".join(f"--set paths.{key}=<value>" for key in missing)
        )
    return folder / template.format(**values)


def load(folder: Path) -> dict:
    path = Path(folder) / MANIFEST
    if not path.exists():
        raise AssetError(f"{folder} holds no {MANIFEST}; create one with `assetgen new`")
    state = json.loads(path.read_text())
    state.setdefault("route", "image")
    for stage in stages(state):
        state["stages"].setdefault(stage, {"status": "pending"})
    for section, defaults in profiles.load(state["profile"]).items():
        params = state["params"].setdefault(section, {})
        for key, value in defaults.items():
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
        raise AssetError(f"params must be an object with the sections {', '.join(state['params'])}")
    paths_changed = params.get("paths") != state["params"].get("paths")
    for stage in stages(state):
        if params[stage] != state["params"][stage] or (paths_changed and stage in RESOLVES_PATHS):
            mark_stale_from(state, stage)
            break
    state["params"] = params
    save(folder, state)
    return state


def mark_stale_from(state: dict, stage: str) -> None:
    order = stages(state)
    for later in order[order.index(stage) :]:
        if state["stages"][later]["status"] == "done":
            state["stages"][later]["status"] = "stale"


def record(folder: Path, stage: str, status: str, metrics: dict, seconds: float, params: dict) -> dict:
    state = load(folder)
    order = stages(state)
    following = order[order.index(stage) + 1 :]
    if following:
        mark_stale_from(state, following[0])
    lifted = {key: metrics.pop(key) for key in LIFTED if key in metrics}
    state["stages"][stage] = {
        "status": status,
        **lifted,
        "metrics": metrics,
        "seconds": round(seconds, 1),
        "finished": time.strftime("%Y-%m-%dT%H:%M:%S"),
        "params": params,
    }
    if status == "done" and params != state["params"][stage]:
        state["stages"][stage]["status"] = "stale"
    save(folder, state)
    return state


def unready_inputs(folder: Path, stage: str) -> list[str]:
    state = load(folder)
    required, optional = INPUTS[stage]
    problems = [f"{name} is missing" for name in required if not path(folder, name).exists()]
    present = [name for name in required + optional if path(folder, name).exists()]
    for producer in dict.fromkeys(PRODUCER[name] for name in present):
        status = state["stages"][producer]["status"]
        if status != "done":
            problems.append(f"stage {producer} is {status}")
    return problems


def adopt(folder: Path, stage: str, files: dict[str, Path]) -> dict:
    for name, source in files.items():
        target = path(folder, name)
        target.parent.mkdir(exist_ok=True)
        if Path(source).resolve() != target.resolve():
            shutil.copyfile(source, target)
    record(folder, stage, "done", {"adopted": sorted(files)}, 0.0, load(folder)["params"][stage])
    return seal(folder, stage)


def seal(folder: Path, stage: str) -> dict:
    state = load(folder)
    state["provenance"] = provenance.environment()
    state["stages"][stage]["files"] = provenance.files_in(Path(folder), stage_dir(folder, stage))
    state["stages"][stage]["assetgen"] = state["provenance"]["assetgen"]
    save(folder, state)
    return state


def record_page(folder: Path, page: Path, extras: dict[str, Path]) -> None:
    state = load(folder)
    state["page"] = {
        "finished": time.strftime("%Y-%m-%dT%H:%M:%S"),
        "files": {shown(folder, page): provenance.sha256(page)},
        "inputs": {shown(folder, Path(p)): provenance.fingerprint(Path(p)) for p in extras.values()},
    }
    save(folder, state)


def shown(folder: Path, file: Path) -> str:
    folder, file = Path(folder).resolve(), Path(file).resolve()
    return file.relative_to(folder).as_posix() if file.is_relative_to(folder) else str(file)


def verify(folder: Path) -> dict:
    state = load(folder)
    recorded = {}
    for entry in [state, state.get("page") or {}, *state["stages"].values()]:
        recorded |= {Path(folder) / name: digest for name, digest in entry.get("files", {}).items()}
        recorded |= {Path(folder) / name: info["sha256"] for name, info in entry.get("inputs", {}).items()}
    missing = sorted(shown(folder, p) for p in recorded if not p.is_file())
    mismatched = sorted(shown(folder, p) for p, d in recorded.items() if p.is_file() and provenance.sha256(p) != d)
    return {"ok": not missing and not mismatched, "mismatched": mismatched, "missing": missing}
