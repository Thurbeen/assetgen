import os
import subprocess
import sys
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parent.parent / "scripts" / "pr_title.py"


def check(title: str | None) -> subprocess.CompletedProcess:
    environment = {key: value for key, value in os.environ.items() if key != "PR_TITLE"}
    if title is not None:
        environment["PR_TITLE"] = title
    return subprocess.run([sys.executable, str(SCRIPT)], env=environment, check=False, capture_output=True, text=True)


@pytest.mark.parametrize(
    "title",
    [
        "feat: a lantern prop",
        "feat(core): store contract in TypeScript",
        "fix(deps): update dependency typebox to v1.5.0",
        "refactor(core)!: rename the manifest field",
        "ci: one gate for hooks and workflows",
    ],
)
def test_a_conventional_title_passes(title):
    result = check(title)
    assert result.returncode == 0, result.stderr
    assert title in result.stdout


@pytest.mark.parametrize(
    ("title", "reason"),
    [
        ("Add a lantern prop", "not a Conventional Commit"),
        ("feature: a lantern prop", "not a Conventional Commit"),
        ("feat:a lantern prop", "not a Conventional Commit"),
        ("feat(Core): a lantern prop", "not a Conventional Commit"),
        ("feat: ", "not a Conventional Commit"),
        ("feat: a lantern prop (#12)", "already ends in a (#N) reference"),
        ("feat: a lantern prop(#12)", "already ends in a (#N) reference"),
        ("", "empty"),
    ],
)
def test_another_title_fails_and_says_why(title, reason):
    result = check(title)
    assert result.returncode == 1
    assert reason in result.stderr


def test_a_failure_lists_the_allowed_types():
    assert "feat, fix, perf" in check("Add a lantern prop").stderr


def test_a_missing_title_is_a_usage_error():
    result = check(None)
    assert result.returncode == 2
    assert "PR_TITLE" in result.stderr
