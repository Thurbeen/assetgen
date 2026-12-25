from statistics import median

FIRST_SECONDS = 600
SHORTEST_SECONDS = 300
LONGEST_SECONDS = 900
TIMES_THE_MEDIAN = 3
MOST_SECONDS_OF_A_JOB = 1100


def within_the_job(limit: float, elapsed: float) -> float:
    return min(limit, max(MOST_SECONDS_OF_A_JOB - elapsed, 1))


class Patience:
    def __init__(self, first: float = FIRST_SECONDS, shortest: float = SHORTEST_SECONDS) -> None:
        self._first = first
        self._shortest = shortest
        self._taken: dict[str, list[float]] = {}

    def took(self, kind: str, seconds: float) -> None:
        self._taken.setdefault(kind, []).append(seconds)

    def limit_of(self, kind: str) -> float:
        taken = self._taken.get(kind)
        if taken is None:
            return self._first
        return min(max(TIMES_THE_MEDIAN * median(taken), self._shortest), LONGEST_SECONDS)
