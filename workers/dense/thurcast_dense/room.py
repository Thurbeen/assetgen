import threading
from collections import deque
from collections.abc import Callable, Generator
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path

from thurcast_klein.contract.job_result import GpuSample

MOST_AT_ONCE = 2
NEEDED_WITH_SPARE = 1.2
BYTES_PER_MIB = 1 << 20
CGROUPS = Path("/sys/fs/cgroup")

type Kind = str


@dataclass(frozen=True)
class Memory:
    card_mib: int
    ram_mib: int

    def highest(self, other: "Memory") -> "Memory":
        return Memory(max(self.card_mib, other.card_mib), max(self.ram_mib, other.ram_mib))

    def holds(self, one: "Memory", other: "Memory") -> bool:
        return (one.card_mib + other.card_mib) * NEEDED_WITH_SPARE <= self.card_mib and (
            one.ram_mib + other.ram_mib
        ) * NEEDED_WITH_SPARE <= self.ram_mib


@dataclass(frozen=True)
class Ram:
    whole_mib: int
    in_use_mib: Callable[[], int]


@dataclass(eq=False)
class Stay:
    key: str
    kind: Kind
    was_shared: bool = False
    is_complete: bool = False
    peak: Memory = Memory(0, 0)


class Room:
    def __init__(self, whole: Memory | None) -> None:
        self._whole = whole
        self._turn = threading.Condition()
        self._line: deque[Stay] = deque()
        self._inside: list[Stay] = []
        self._peaks: dict[Kind, Memory] = {}

    @contextmanager
    def held(self, key: str, kind: Kind, alone: bool = False) -> Generator[Stay]:
        stay = Stay(key, kind)
        with self._turn:
            if alone:
                self._whole = None
                self._line.appendleft(stay)
            else:
                self._line.append(stay)
            self._turn.wait_for(lambda: self._line[0] is stay and self._fits(stay))
            self._line.popleft()
            self._inside.append(stay)
            if len(self._inside) > 1:
                for each in self._inside:
                    each.was_shared = True
            self._turn.notify_all()
        try:
            yield stay
        finally:
            with self._turn:
                self._inside.remove(stay)
                if stay.is_complete and not stay.was_shared:
                    self._peaks[kind] = stay.peak.highest(self._peaks.get(kind, stay.peak))
                self._turn.notify_all()

    def saw(self, in_use: Memory) -> None:
        with self._turn:
            if len(self._inside) == 1:
                [stay] = self._inside
                stay.peak = stay.peak.highest(in_use)

    def _fits(self, stay: Stay) -> bool:
        if not self._inside:
            return True
        if self._whole is None or len(self._inside) >= MOST_AT_ONCE:
            return False
        [other] = self._inside
        if other.key == stay.key:
            return False
        ours, theirs = self._peaks.get(stay.kind), self._peaks.get(other.kind)
        return ours is not None and theirs is not None and self._whole.holds(ours, theirs)


def ram_of_the_container(cgroups: Path = CGROUPS) -> Ram | None:
    for folder, limit, used, prefix in (
        (cgroups, "memory.max", "memory.current", ""),
        (cgroups / "memory", "memory.limit_in_bytes", "memory.usage_in_bytes", "total_"),
    ):
        reclaimable = (f"{prefix}active_file", f"{prefix}inactive_file")

        def in_use_mib(folder: Path = folder, used: str = used, reclaimable: tuple[str, ...] = reclaimable) -> int:
            kept = dict(line.split() for line in (folder / "memory.stat").read_text().splitlines())
            return (int((folder / used).read_text()) - sum(int(kept[name]) for name in reclaimable)) // BYTES_PER_MIB

        try:
            whole = int((folder / limit).read_text()) // BYTES_PER_MIB
            in_use_mib()
        except (OSError, ValueError, KeyError):
            continue
        return Ram(whole, in_use_mib)
    return None


def last_seconds(samples: list[GpuSample], seconds: float) -> list[GpuSample]:
    kept: list[GpuSample] = []
    for sample in reversed(samples):
        if seconds <= 0:
            break
        kept.append({**sample, "seconds": round(min(sample["seconds"], seconds), 3)})
        seconds -= sample["seconds"]
    return kept[::-1]
