import os
import sys
from pathlib import Path

NAME = "thurcast"
FORMER_NAME = "assetsmith"

warned: set[str] = set()


def warn_once(message: str) -> None:
    if message not in warned:
        warned.add(message)
        print(f"{NAME}: {message}", file=sys.stderr)


def env_var(suffix: str, default: str | None = None) -> str | None:
    current = f"{NAME.upper()}_{suffix}"
    legacy = f"{FORMER_NAME.upper()}_{suffix}"
    if os.environ.get(current):
        return os.environ[current]
    if not os.environ.get(legacy):
        return default
    warn_once(f"{legacy} is deprecated, use {current}")
    return os.environ[legacy]


def cache_root() -> Path:
    home = Path(os.environ.get("HOME") or Path.home())
    path = Path(os.environ.get("XDG_CACHE_HOME") or home / ".cache") / NAME
    old = path.parent / FORMER_NAME
    if path.exists() or not old.exists():
        return path
    warn_once(f"{old} is deprecated, move it to {path}")
    return old
