from statistics import median

FIRST_SECONDS = 600
SHORTEST_SECONDS = 300
LONGEST_SECONDS = 900
TIMES_THE_MEDIAN = 3


class Patience:
    def __init__(self, first: float = FIRST_SECONDS, shortest: float = SHORTEST_SECONDS) -> None:
        self._first = first
        self._shortest = shortest
        self._taken: dict[str, list[float]] = {}

    def took(self, kind: str, seconds: float) -> None:
        self._taken.setdefault(kind, []).append(seconds)

    def limit_of(self, kind: str, asked: float | None = None) -> float:
        if asked is not None:
            return min(asked, LONGEST_SECONDS)
        taken = self._taken.get(kind)
        if taken is None:
            return self._first
        return min(max(TIMES_THE_MEDIAN * median(taken), self._shortest), LONGEST_SECONDS)
