import re
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

LOG_TAIL_BYTES = 16_384
CUT_LINE = re.compile(rb"\A[^\r\n]*[\r\n]?")


@dataclass(frozen=True)
class Sign:
    step: str
    done: int = 0
    of: int = 0
    at: float = field(default_factory=time.monotonic)


class Activity:
    def __init__(self, job_key: str, log: Path) -> None:
        self.job_key = job_key
        self._log = log
        self._last = Sign("")

    def show(self, step: str, done: int = 0, of: int = 0) -> None:
        self._last = Sign(step, done, of)

    def told(self) -> dict[str, Any]:
        last = self._last
        return {
            "step": last.step,
            **({"done": last.done, "of": last.of} if last.of else {}),
            "quiet_seconds": round(time.monotonic() - last.at, 1),
            "log": self._log_tail(),
        }

    def _log_tail(self) -> str:
        try:
            with self._log.open("rb") as log:
                skipped = max(0, self._log.stat().st_size - LOG_TAIL_BYTES)
                log.seek(skipped)
                tail = log.read()
            return (CUT_LINE.sub(b"", tail) if skipped else tail).decode(errors="replace")
        except OSError:
            return ""
