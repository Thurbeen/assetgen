import os
import shutil
import sys
from datetime import UTC, datetime
from pathlib import Path

LEGACY_NAME = "assetgen"
NAME = "assetsmith"
MARKER = f".migrated-from-{LEGACY_NAME}"

warned_variables: set[str] = set()


def warn(message: str) -> None:
    print(f"{NAME}: {message}", file=sys.stderr)


def env_var(suffix: str, default: str | None = None) -> str | None:
    current = f"{NAME.upper()}_{suffix}"
    legacy = f"{LEGACY_NAME.upper()}_{suffix}"
    if os.environ.get(current):
        return os.environ[current]
    if not os.environ.get(legacy):
        return default
    if legacy not in warned_variables:
        warned_variables.add(legacy)
        warn(f"{legacy} is deprecated, use {current}")
    return os.environ[legacy]


def migrate_legacy_roots() -> None:
    home = Path(os.environ.get("HOME") or Path.home())
    parents = [
        Path(os.environ.get("XDG_CONFIG_HOME") or home / ".config"),
        Path(os.environ.get("XDG_STATE_HOME") or home / ".local" / "state"),
    ]
    for parent in parents:
        old, created = parent / LEGACY_NAME, parent / NAME
        if not old.is_dir() or os.path.lexists(created):
            continue
        try:
            copy_root(old, created)
            warn(f"copied {old} to {created}; the old folder is kept and no longer read")
        except OSError as error:
            warn(f"could not copy {old} to {created}: {error}")


def copy_root(old: Path, created: Path) -> None:
    staging = created.parent / f".{created.name}.migrating-{os.getpid()}"
    shutil.rmtree(staging, ignore_errors=True)
    try:
        shutil.copytree(old, staging, symlinks=True)
        (staging / MARKER).write_text(f"{datetime.now(UTC).isoformat()}\n")
        staging.rename(created)
    finally:
        shutil.rmtree(staging, ignore_errors=True)


def usable_root(path: Path) -> Path:
    old = path.parent / LEGACY_NAME
    if path.exists() or not old.exists():
        return path
    warn(f"{old} is deprecated, move it to {path}")
    return old
