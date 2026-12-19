import hashlib
import json
from dataclasses import dataclass
from pathlib import Path
from typing import cast

from .contract.job import Job
from .contract.job_result import Check, JobResult
from .validate import problems

RESULT_FILE = "result.json"

type Metrics = dict[str, object]


class OperationFailure(Exception):
    pass


@dataclass(frozen=True)
class Checked:
    metrics: Metrics
    checks: list[Check]


@dataclass(frozen=True)
class JobFolder:
    folder: Path
    job: Job

    @property
    def out(self) -> Path:
        return self.folder / self.job["output_dir"]

    def only_input(self, suffix: str, param: str) -> tuple[str, Path]:
        named = self.job["params"].get(param)
        candidates = [name for name in sorted(self.job["inputs"]) if name.endswith(suffix)]
        if named is None and len(candidates) != 1:
            raise OperationFailure(
                f"the job has {len(candidates)} {suffix} inputs ({', '.join(candidates)}): name one with the param {param}"
            )
        name = candidates[0] if named is None else named
        if name not in self.job["inputs"]:
            raise OperationFailure(
                f"the param {param} names {name!r}, which is not an input of the job; inputs: {', '.join(sorted(self.job['inputs']))}"
            )
        return name, self.folder / self.job["inputs"][name]["path"]

    def text(self, param: str, default: str) -> str:
        value = self.job["params"].get(param, default)
        if not isinstance(value, str):
            raise OperationFailure(f"the param {param} must be a string, not {value!r}")
        return value

    def whole(self, param: str, default: int, minimum: int) -> int:
        value = self.job["params"].get(param, default)
        if not isinstance(value, int) or isinstance(value, bool) or value < minimum:
            raise OperationFailure(f"the param {param} must be a whole number of at least {minimum}, not {value!r}")
        return value

    def number(self, param: str, default: float) -> float:
        value = self.job["params"].get(param, default)
        if not isinstance(value, (int, float)) or isinstance(value, bool) or value < 0:
            raise OperationFailure(f"the param {param} must be a number of at least 0, not {value!r}")
        return float(value)


def read_job(path: Path) -> JobFolder:
    document: object = json.loads(path.read_text())
    broken = problems(document, Job)
    if broken:
        raise SystemExit(f"{path} breaks the job contract: {'; '.join(broken)}")
    return JobFolder(path.parent, cast(Job, document))


def hashed_outputs(out: Path) -> dict[str, str]:
    files = sorted(path for path in out.rglob("*") if path.is_file())
    return {path.relative_to(out).as_posix(): hashlib.sha256(path.read_bytes()).hexdigest() for path in files}


def write_result(folder: Path, result: JobResult) -> None:
    broken = problems(result, JobResult)
    if broken:
        raise SystemExit(f"the result breaks the contract: {'; '.join(broken)}")
    temporary = folder / f"{RESULT_FILE}.tmp"
    temporary.write_text(json.dumps(result, indent=1))
    temporary.replace(folder / RESULT_FILE)
