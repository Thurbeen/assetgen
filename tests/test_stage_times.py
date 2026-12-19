import json
import sys
from datetime import datetime
from pathlib import Path

import pytest

from assetsmith import asset
from assetsmith.stages import main


def stage_record(folder: Path, stage: str) -> dict:
    return json.loads((folder / "asset.json").read_text())["stages"][stage]


def instant(text: str) -> datetime:
    parsed = datetime.fromisoformat(text)
    assert parsed.tzinfo is not None, f"{text} names no time zone"
    return parsed


@pytest.fixture
def folders(tmp_path: Path) -> list[Path]:
    return [asset.create(tmp_path / "work", name, "a lantern", "generic", [], None) for name in ("one", "two")]


def test_a_running_stage_says_when_it_started_and_a_finished_one_when_it_ended(folders, monkeypatch):
    seen = {}

    def run(folder, state, params):
        seen[folder.name] = stage_record(folder, "concept")
        return {"made": 1}

    monkeypatch.setattr(sys, "argv", ["concept", str(folders[0])])
    main("concept", run)

    during = seen["one"]
    assert during["status"] == "pending"
    assert "ended_at" not in during
    after = stage_record(folders[0], "concept")
    assert after["status"] == "done"
    assert after["started_at"] == during["started_at"]
    assert instant(after["ended_at"]) >= instant(after["started_at"])
    assert {"finished", "seconds", "metrics", "params"} <= after.keys()


def test_a_stage_that_fails_in_a_batch_still_records_both_times(folders, monkeypatch):
    def run(folder, state, params):
        if folder.name == "two":
            raise RuntimeError("out of memory")
        return {}

    monkeypatch.setattr(sys, "argv", ["concept", *map(str, folders)])
    with pytest.raises(SystemExit):
        main("concept", run)

    failed = stage_record(folders[1], "concept")
    assert failed["status"] == "failed"
    assert instant(failed["ended_at"]) >= instant(failed["started_at"])
