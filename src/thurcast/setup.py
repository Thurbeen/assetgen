import subprocess

from huggingface_hub import snapshot_download

from .errors import AssetError
from .stages import concept, cutout, shape


def run(models: list[str]) -> dict:
    url, commit = shape.TRIPOSG_CODE
    code = shape.HOME / "TripoSG"
    if not (code / ".git").is_dir():
        if code.exists():
            raise AssetError(f"{code} exists but is not a git checkout; move it away and run setup again")
        code.parent.mkdir(parents=True, exist_ok=True)
        subprocess.run(["git", "clone", "--quiet", url, str(code)], check=True)
    if shape.triposg_commit(code) != commit:
        subprocess.run(["git", "-C", str(code), "fetch", "--quiet", "origin", commit], check=True)
        subprocess.run(["git", "-C", str(code), "checkout", "--quiet", commit], check=True)
    weights = [concept.MODELS[m] for m in models] + [cutout.BIREFNET, shape.TRIPOSG_WEIGHTS]
    for repo, revision in weights:
        snapshot_download(repo, revision=revision, ignore_patterns=["flux-2-klein-4b.safetensors"])
    return {"triposg_code": str(code), "weights": [f"{r}@{v[:8]}" for r, v in weights]}
