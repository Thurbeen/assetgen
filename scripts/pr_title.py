"""Check that a pull request title is the Conventional Commit a squash merge lands.

usage: PR_TITLE='feat(core): a short subject' python3 scripts/pr_title.py

Exit 0 when the title passes, 1 when it does not, 2 when PR_TITLE is not set.
"""

import os
import re
import sys

TYPES = ("feat", "fix", "perf", "refactor", "docs", "style", "test", "chore", "build", "ci", "revert")
CONVENTIONAL = re.compile(rf"({'|'.join(TYPES)})(\([a-z0-9][a-z0-9-]*\))?!?: \S.*")
SQUASH_REFERENCE = re.compile(r"\s\(#\d+\)\s*$")


def problem(title: str) -> str | None:
    if not title.strip():
        return "The pull request title is empty."
    if SQUASH_REFERENCE.search(title):
        return (
            "The pull request title already ends in a (#N) reference. Squash merge appends it: drop it from the title."
        )
    if not CONVENTIONAL.fullmatch(title):
        return (
            "The pull request title is not a Conventional Commit.\n"
            "  expected: <type>(<scope>): <subject>, the scope optional, in lower case\n"
            f"  allowed types: {', '.join(TYPES)}"
        )
    return None


def main() -> int:
    title = os.environ.get("PR_TITLE")
    if title is None:
        print(__doc__, file=sys.stderr)
        return 2
    found = problem(title)
    if found:
        print(f"{found}\n\n  title: {title}", file=sys.stderr)
        return 1
    print(f"Pull request title is a Conventional Commit: {title}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
