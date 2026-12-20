import json
from pathlib import Path

import numpy as np
import pytest
import trimesh
from PIL import Image

from assetsmith import asset, cli, guide
from assetsmith.errors import AssetError
from assetsmith.stages import concept, views

EXAMPLE = Path(__file__).parents[1] / "examples" / "tabletop"
WIDTH, HEIGHT, DEPTH = 2.0, 1.0, 0.5


def example_asset(tmp_path: Path, asset_id: str) -> Path:
    entry = next(entry for entry in json.loads((EXAMPLE / "assets.json").read_text()) if entry["id"] == asset_id)
    folder = asset.create(
        tmp_path, asset_id, entry["prompt"], "generic", [], None, project=EXAMPLE / "project.json", kind=entry["kind"]
    )
    Image.new("RGB", (256, 256), "white").save(folder / "concept.png")
    return folder


def with_box_proxy(folder: Path) -> Path:
    trimesh.creation.box(extents=(WIDTH, HEIGHT, DEPTH)).export(folder / "raw.glb")
    return folder


def drawn_extent(path: Path) -> tuple[int, int]:
    pixels = np.asarray(Image.open(path).convert("L"))
    rows, columns = np.nonzero(pixels < 250)
    return columns.max() - columns.min() + 1, rows.max() - rows.min() + 1


@pytest.fixture
def references(monkeypatch):
    given = {}

    def generate_many(params, prompts, reference):
        for prompt in prompts:
            given[prompt] = reference if isinstance(reference, list) else [reference]
        return [Image.new("RGB", (8, 8)) for _ in prompts]

    monkeypatch.setattr(concept, "generate_many", generate_many)
    monkeypatch.setattr(concept, "warm", lambda params, prompts: None)
    monkeypatch.setattr(concept.torch.cuda, "reset_peak_memory_stats", lambda: None)
    monkeypatch.setattr(concept.torch.cuda, "max_memory_allocated", lambda: 0)
    return given


@pytest.mark.parametrize(
    ("asset_id", "side", "across", "up"),
    [("coin-token", "top", WIDTH, DEPTH), ("paper-lamp", "left", DEPTH, HEIGHT)],
)
def test_a_shape_guide_is_drawn_from_the_proxy_for_each_view_and_the_views_stage_draws_from_it(
    tmp_path: Path, references, asset_id, side, across, up
):
    folder = with_box_proxy(example_asset(tmp_path, asset_id))

    written = guide.run(folder)

    assert written == {side: f"shape_{side}.png"}
    state = asset.load(folder)
    assert state["params"]["views"][f"{side}_shape"] == f"shape_{side}.png"
    width, height = drawn_extent(folder / f"shape_{side}.png")
    assert width / height == pytest.approx(across / up, rel=0.05)

    views.run(folder, state, state["params"]["views"])
    (prompt,) = [prompt for prompt in references if prompt != state["prompt"]]
    _, shape = references[prompt]
    assert np.array_equal(np.asarray(shape), np.asarray(Image.open(folder / f"shape_{side}.png").convert("RGB")))


def test_the_back_and_side_profiles_face_the_way_the_view_rules_say(tmp_path: Path):
    folder = example_asset(tmp_path, "scout")
    nose = trimesh.creation.box(extents=(0.2, 0.2, 0.6))
    nose.apply_translation((0.0, 0.3, 0.5))
    trimesh.util.concatenate([trimesh.creation.box(extents=(0.6, 1.0, 0.6)), nose]).export(folder / "raw.glb")

    guide.run(folder)

    def nose_points(side: str) -> str:
        pixels = np.asarray(Image.open(folder / f"shape_{side}.png").convert("L")) < 250
        widths = pixels.sum(axis=1)
        nose_rows = pixels[widths == widths.max()]
        nose_centre = np.nonzero(nose_rows)[1].mean()
        body_centre = np.nonzero(pixels)[1].mean()
        return "left" if nose_centre < body_centre else "right"

    assert nose_points("left") == "left"
    assert nose_points("right") == "right"


def test_an_asset_with_no_proxy_mesh_gets_a_flat_slab_only_when_asked(tmp_path: Path, capsys):
    folder = example_asset(tmp_path, "coin-token")

    with pytest.raises(AssetError, match="raw.glb"):
        guide.run(folder)

    cli.command(["asset", "guide", str(folder), "--proxy", "slab"])

    assert json.loads(capsys.readouterr().out) == {"top": "shape_top.png"}
    width, height = drawn_extent(folder / "shape_top.png")
    assert width == pytest.approx(height, rel=0.05)


def test_a_new_guide_marks_the_views_and_every_later_stage_stale(tmp_path: Path):
    folder = with_box_proxy(example_asset(tmp_path, "coin-token"))
    state = asset.load(folder)
    for stage in asset.STAGES:
        state["stages"][stage]["status"] = "done"
    asset.save(folder, state)

    guide.run(folder)

    stages = asset.load(folder)["stages"]
    assert [stages[stage]["status"] for stage in asset.STAGES] == ["done", "stale", "stale", "stale", "stale"]


def test_a_mesh_with_inward_faces_still_leaves_no_hole_in_the_guide(tmp_path: Path):
    folder = example_asset(tmp_path, "coin-token")
    box = trimesh.creation.box(extents=(1.0, 1.0, 1.0))
    upward = box.face_normals[:, 1] > 0.5
    faces = box.faces.copy()
    faces[upward] = faces[upward][:, ::-1]
    trimesh.Trimesh(box.vertices, faces, process=False).export(folder / "raw.glb")

    guide.run(folder)

    pixels = np.asarray(Image.open(folder / "shape_top.png").convert("L")) < 250
    assert pixels.any()
    rows, columns = np.nonzero(pixels)
    assert pixels[rows.min() : rows.max() + 1, columns.min() : columns.max() + 1].all()


def test_the_back_is_mirrored_from_the_front_and_the_top_has_the_front_at_the_bottom(tmp_path: Path):
    folder = asset.create(tmp_path, "crate", "a crate", "generic", ["views.sides=['back', 'top']"], None)
    Image.new("RGB", (256, 256), "white").save(folder / "concept.png")
    marker = trimesh.creation.box(extents=(0.2, 0.2, 0.2))
    marker.apply_translation((0.3, 0.4, 0.6))
    trimesh.util.concatenate([trimesh.creation.box(extents=(1.0, 0.6, 1.0)), marker]).export(folder / "raw.glb")

    guide.run(folder)

    def marker_side(view: str, rows: slice) -> str:
        pixels = np.asarray(Image.open(folder / f"shape_{view}.png").convert("L")) < 250
        filled = np.nonzero(pixels.any(axis=1))[0]
        edge = pixels[filled[rows]]
        return "left" if np.nonzero(edge)[1].mean() < np.nonzero(pixels)[1].mean() else "right"

    assert marker_side("back", slice(0, 3)) == "left"
    assert marker_side("top", slice(-3, None)) == "right"


def test_a_guide_drawn_again_over_an_earlier_one_marks_the_views_stale(tmp_path: Path):
    folder = example_asset(tmp_path, "coin-token")
    guide.run(folder, proxy="slab")
    state = asset.load(folder)
    for stage in asset.STAGES:
        state["stages"][stage]["status"] = "done"
    asset.save(folder, state)
    with_box_proxy(folder)

    guide.run(folder)

    assert asset.load(folder)["stages"]["views"]["status"] == "stale"
