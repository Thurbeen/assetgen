import tomllib
from importlib import resources
from pathlib import Path

from .errors import AssetError


def names() -> list[str]:
    return sorted(p.name.removesuffix(".toml") for p in _folder().iterdir() if p.name.endswith(".toml"))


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


def _folder():
    return resources.files("assetgen") / "profiles"


def _read(name: str) -> dict:
    path = _folder() / f"{name}.toml"
    if not path.is_file():
        raise AssetError(f"unknown profile {name!r}; profiles: {', '.join(names())}")
    return tomllib.loads(Path(str(path)).read_text())
