import os
import shutil
import sys
from datetime import UTC, datetime
from pathlib import Path

LEGACY_NAME = "assetgen"
NAME = "assetsmith"
MARKER = f".migrated-from-{LEGACY_NAME}"
MAX_PID = 4194304
STAGING_PREFIX = f".{NAME}.migrating-"

warned_variables: set[str] = set()


def warn(message: str) -> None:
    print(f"{NAME}: {message}", file=sys.stderr)


def warn_legacy_command() -> None:
    warn(f"{LEGACY_NAME} is deprecated, use {NAME}")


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
        remove_stale_staging(parent)
        old, created = parent / LEGACY_NAME, parent / NAME
        if not os.path.lexists(old) or os.path.lexists(created):
            continue
        try:
            copy_root(old, created)
            warn(f"copied {old} to {created}; the old folder is kept and no longer read")
        except OSError as error:
            warn(f"could not copy {old} to {created}: {error}")


def process_exists(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except (OSError, OverflowError, ValueError):
        return True
    return True


def remove_stale_staging(parent: Path) -> None:
    try:
        entries = list(parent.glob(f"{STAGING_PREFIX}*"))
    except OSError:
        return
    for entry in entries:
        suffix = entry.name.removeprefix(STAGING_PREFIX)
        if not (suffix.isascii() and suffix.isdigit()) or len(suffix) > 7:
            continue
        if not 1 <= int(suffix) <= MAX_PID or process_exists(int(suffix)):
            continue
        shutil.rmtree(entry, ignore_errors=True)


def copy_root(old: Path, created: Path) -> None:
    staging = created.parent / f"{STAGING_PREFIX}{os.getpid()}"
    shutil.rmtree(staging, ignore_errors=True)
    try:
        if old.is_symlink():
            staging.symlink_to(os.readlink(old))
        else:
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
