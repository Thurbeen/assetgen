import os
import sys
from pathlib import Path

NAME = "thurcast"
FORMER_NAME = "assetsmith"

warned_variables: set[str] = set()
warned_roots: set[Path] = set()


def warn(message: str) -> None:
    print(f"{NAME}: {message}", file=sys.stderr)


def warn_legacy_command() -> None:
    warn(f"{FORMER_NAME} is deprecated, use {NAME}")


def env_var(suffix: str, default: str | None = None) -> str | None:
    current = f"{NAME.upper()}_{suffix}"
    legacy = f"{FORMER_NAME.upper()}_{suffix}"
    if os.environ.get(current):
        return os.environ[current]
    if not os.environ.get(legacy):
        return default
    if legacy not in warned_variables:
        warned_variables.add(legacy)
        warn(f"{legacy} is deprecated, use {current}")
    return os.environ[legacy]


def usable_root(path: Path) -> Path:
    old = path.parent / FORMER_NAME
    if path.exists() or not old.exists():
        return path
    if old not in warned_roots:
        warned_roots.add(old)
        warn(f"{old} is deprecated, move it to {path}")
    return old


def cache_root() -> Path:
    home = Path(os.environ.get("HOME") or Path.home())
    return usable_root(Path(os.environ.get("XDG_CACHE_HOME") or home / ".cache") / NAME)


def config_root() -> Path:
    home = Path(os.environ.get("HOME") or Path.home())
    return usable_root(Path(os.environ.get("XDG_CONFIG_HOME") or home / ".config") / NAME)
