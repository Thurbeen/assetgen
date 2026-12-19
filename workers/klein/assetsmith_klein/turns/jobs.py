import hashlib
import json
import os
from pathlib import Path
from typing import Any

from ..contract.job import Job
from ..contract.job_result import JobResult


def sha256_of(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as file:
        for chunk in iter(lambda: file.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def write_atomically(path: Path, document: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    partial = path.with_name(f".{path.name}.partial")
    partial.write_text(json.dumps(document, indent=1))
    os.replace(partial, path)


class JobFolder:
    def __init__(self, job_file: Path) -> None:
        self.root = job_file.parent
        self.job: Job = json.loads(job_file.read_text())
        self.out = self.root / self.job["output_dir"]
        self.out.mkdir(parents=True, exist_ok=True)

    @property
    def params(self) -> dict[str, Any]:
        return self.job["params"]

    def input(self, name: str) -> Path:
        return self.root / self.job["inputs"][name]["path"]

    def inputs_under(self, prefix: str) -> dict[str, Path]:
        return {
            name.removeprefix(prefix): self.root / entry["path"]
            for name, entry in self.job["inputs"].items()
            if name.startswith(prefix)
        }

    def outputs(self) -> dict[str, str]:
        return {
            path.relative_to(self.out).as_posix(): sha256_of(path)
            for path in sorted(self.out.rglob("*"))
            if path.is_file()
        }

    def progress(self, document: dict[str, Any]) -> None:
        write_atomically(self.root / "progress.json", document)

    def finish(self, metrics: dict[str, Any], model_revision: str | None, tools: dict[str, str]) -> None:
        result: JobResult = {
            "version": 2,
            "job_key": self.job["job_key"],
            "status": "ok",
            "outputs": self.outputs(),
            "metrics": metrics,
            "model_revision": model_revision,
            "tool_versions": tools,
        }
        write_atomically(self.root / "result.json", result)

    def fail(self, error: str) -> None:
        result: JobResult = {
            "version": 2,
            "job_key": self.job["job_key"],
            "status": "failed",
            "outputs": {},
            "metrics": {},
            "model_revision": None,
            "tool_versions": {},
            "error": error[-2000:],
        }
        write_atomically(self.root / "result.json", result)
