import hashlib
import platform
import subprocess
from importlib import metadata
from pathlib import Path

PACKAGES = ("bpy", "torch", "diffusers", "transformers")


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as file:
        for block in iter(lambda: file.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def git_state(folder: Path) -> dict | None:
    def git(*args: str) -> subprocess.CompletedProcess:
        return subprocess.run(["git", "-C", str(folder), *args], capture_output=True, text=True, check=False)

    head = git("rev-parse", "HEAD")
    if head.returncode != 0:
        return None
    return {"commit": head.stdout.strip(), "dirty": bool(git("status", "--porcelain").stdout.strip())}


def fingerprint(path: Path) -> dict:
    return {"sha256": sha256(path), "git": git_state(path.parent)}


def installed(package: str) -> str | None:
    try:
        return metadata.version(package)
    except metadata.PackageNotFoundError:
        return None


def environment() -> dict:
    return {
        "assetgen": git_state(Path(__file__).parent),
        "python": platform.python_version(),
        **{package: installed(package) for package in PACKAGES},
    }


def files_in(folder: Path, under: Path) -> dict[str, str]:
    return {p.relative_to(folder).as_posix(): sha256(p) for p in sorted(under.rglob("*")) if p.is_file()}
