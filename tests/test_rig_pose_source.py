import json
from pathlib import Path

import pytest
from PIL import Image

from assetsmith import asset, cli
from assetsmith.stages import cutout


def saved(folder: Path, *names: str) -> None:
    for name in names:
        Image.new("RGB", (8, 8)).save(folder / name)


def test_the_cutout_takes_a_rig_pose_image_over_the_concept_view_it_stands_for(tmp_path: Path):
    saved(tmp_path, "concept.png", "concept_back.png", "concept_left.png", "rig_pose.png", "rig_pose_left.png")

    assert cutout.sources(tmp_path, {"rig_pose": asset.concept_marks(tmp_path)}) == [
        ("rig_pose.png", "cutout.png"),
        ("concept_back.png", "cutout_back.png"),
        ("rig_pose_left.png", "cutout_left.png"),
        ("concept_right.png", "cutout_right.png"),
    ]


def test_without_a_rig_pose_image_the_cutout_reads_the_concept_and_its_views(tmp_path: Path):
    saved(tmp_path, "concept.png")

    assert cutout.sources(tmp_path, {})[0] == ("concept.png", "cutout.png")


def test_assetsmith_rig_pose_brings_an_approved_image_in_and_the_cutout_runs_again(tmp_path: Path, capsys):
    folder = asset.create(tmp_path, "tom", "a gnome", "generic", [], None)
    saved(folder, "concept.png", "concept_left.png")
    state = asset.load(folder)
    for stage in asset.STAGES:
        state["stages"][stage]["status"] = "done"
    asset.save(folder, state)
    saved(tmp_path, "approved-left.png")

    cli.main(["rig-pose", str(folder), str(tmp_path / "approved-left.png"), "--view", "left"])

    printed = json.loads(capsys.readouterr().out)
    assert [printed["stages"][stage]["status"] for stage in asset.STAGES] == ["done", "done", "stale", "stale", "stale"]
    assert ("rig_pose_left.png", "cutout_left.png") in cutout.sources(folder, printed)
    assert ("concept.png", "cutout.png") in cutout.sources(folder, printed)


def test_a_rig_pose_image_of_a_view_the_cutout_does_not_cut_is_refused(tmp_path: Path):
    folder = asset.create(tmp_path, "well", "a well", "generic", [], None)
    saved(tmp_path, "top.png")

    with pytest.raises(SystemExit, match="assetsmith: top"):
        cli.main(["rig-pose", str(folder), str(tmp_path / "top.png"), "--view", "top"])


def test_a_rig_pose_image_counts_while_the_concept_it_was_drawn_from_is_unchanged(tmp_path: Path, capsys):
    folder = asset.create(tmp_path, "tom", "a gnome", "generic", [], None)
    saved(folder, "concept.png", "concept_left.png")
    saved(tmp_path, "front.png", "left.png")
    cli.main(["rig-pose", str(folder), str(tmp_path / "front.png")])
    cli.main(["rig-pose", str(folder), str(tmp_path / "left.png"), "--view", "left"])
    capsys.readouterr()

    asset.record(folder, "concept", "done", {}, 1.0, asset.load(folder)["params"]["concept"])
    assert cutout.sources(folder, asset.load(folder))[0] == ("rig_pose.png", "cutout.png"), "a re-run keeps them"

    Image.new("RGB", (8, 8), "red").save(folder / "concept.png")
    sources = cutout.sources(folder, asset.load(folder))
    assert sources[0] == ("concept.png", "cutout.png"), "a redrawn concept outdates its rig pose"
    assert ("rig_pose_left.png", "cutout_left.png") in sources, "the left view did not change"


def test_a_rig_pose_image_that_is_not_there_is_named(tmp_path: Path):
    folder = asset.create(tmp_path, "tom", "a gnome", "generic", [], None)

    with pytest.raises(SystemExit, match="assetsmith: .*missing.png is not a file"):
        cli.main(["rig-pose", str(folder), str(tmp_path / "missing.png")])


def test_a_rig_pose_image_waits_for_the_concept_view_it_stands_for(tmp_path: Path):
    folder = asset.create(tmp_path, "tom", "a gnome", "generic", [], None)
    saved(folder, "concept.png")
    saved(tmp_path, "left.png")

    with pytest.raises(SystemExit, match="assetsmith: concept_left.png is not drawn yet: run the views stage first"):
        cli.main(["rig-pose", str(folder), str(tmp_path / "left.png"), "--view", "left"])
