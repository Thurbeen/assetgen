import tomllib
from importlib import resources
from pathlib import Path


def names() -> list[str]:
    return sorted(p.name.removesuffix(".toml") for p in _folder().iterdir() if p.name.endswith(".toml"))


def load(name: str) -> dict:
    params = _read("generic")
    if name != "generic":
        for stage, values in _read(name).items():
            params.setdefault(stage, {}).update(values)
    return params


def parse_override(text: str) -> tuple[str, str, object]:
    key, _, raw = text.partition("=")
    stage, _, name = key.partition(".")
    if not name or not raw:
        raise SystemExit(f"--set wants stage.key=value, got {text!r}")
    value = tomllib.loads(f"v = {raw}")["v"] if _is_toml_literal(raw) else raw
    return stage, name, value


def _is_toml_literal(raw: str) -> bool:
    try:
        tomllib.loads(f"v = {raw}")
    except tomllib.TOMLDecodeError:
        return False
    return True


def _folder():
    return resources.files("assetgen") / "profiles"


def _read(name: str) -> dict:
    path = _folder() / f"{name}.toml"
    if not path.is_file():
        raise SystemExit(f"unknown profile {name!r}; profiles: {', '.join(names())}")
    return tomllib.loads(Path(str(path)).read_text())
