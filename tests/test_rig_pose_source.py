from pathlib import Path

from PIL import Image

from assetgen.stages import cutout


def saved(folder: Path, *names: str) -> None:
    for name in names:
        Image.new("RGB", (8, 8)).save(folder / name)


def test_the_cutout_takes_a_rig_pose_image_over_the_concept_view_it_stands_for(tmp_path: Path):
    saved(tmp_path, "concept.png", "concept_back.png", "concept_left.png", "rig_pose.png", "rig_pose_left.png")

    assert cutout.sources(tmp_path) == [
        ("rig_pose.png", "cutout.png"),
        ("concept_back.png", "cutout_back.png"),
        ("rig_pose_left.png", "cutout_left.png"),
        ("concept_right.png", "cutout_right.png"),
    ]


def test_without_a_rig_pose_image_the_cutout_reads_the_concept_and_its_views(tmp_path: Path):
    saved(tmp_path, "concept.png")

    assert cutout.sources(tmp_path)[0] == ("concept.png", "cutout.png")
