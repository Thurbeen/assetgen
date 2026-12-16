import json
from pathlib import Path

import numpy as np
import pytest
import trimesh
from PIL import Image

from assetgen import asset, cli, guide
from assetgen.errors import AssetError
from assetgen.stages import concept, views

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
    assert len(references[prompt]) == 2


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

    cli.command(["guide", str(folder), "--proxy", "slab"])

    assert json.loads(capsys.readouterr().out) == {"top": "shape_top.png"}
    width, height = drawn_extent(folder / "shape_top.png")
    assert width == pytest.approx(height, rel=0.05)
