import os
import tomllib
from importlib import resources
from pathlib import Path

from .errors import AssetError


def names() -> list[str]:
    return sorted(_files())


def load(name: str) -> dict:
    params = _read("generic")
    if name != "generic":
        for stage, values in _read(name).items():
            params.setdefault(stage, {}).update(values)
    return params


def parse_override(text: str, params: dict) -> tuple[str, str, object]:
    key, _, raw = text.partition("=")
    stage, _, name = key.partition(".")
    if not name or not raw:
        raise AssetError(f"--set wants stage.key=value, got {text!r}")
    if name not in params.get(stage, {}):
        known = ", ".join(f"{stage}.{k}" for k in params.get(stage, {})) or f"stages are {', '.join(params)}"
        raise AssetError(f"unknown param {stage}.{name}; known: {known}")
    try:
        value = tomllib.loads(f"v = {raw}")["v"]
    except tomllib.TOMLDecodeError:
        value = raw
    return stage, name, value


def private_folder() -> Path:
    if os.environ.get("ASSETSMITH_PROFILES"):
        return Path(os.environ["ASSETSMITH_PROFILES"])
    return Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config") / "assetsmith" / "profiles"


def _files() -> dict[str, Path]:
    bundled = Path(str(resources.files("assetsmith") / "profiles"))
    folders = [bundled, private_folder()]
    return {p.stem: p for folder in folders if folder.is_dir() for p in folder.glob("*.toml")}


def _read(name: str) -> dict:
    files = _files()
    if name not in files:
        raise AssetError(f"unknown profile {name!r}; profiles: {', '.join(sorted(files))}")
    return tomllib.loads(files[name].read_text())
