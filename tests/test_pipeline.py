import json
import subprocess
import sys
from pathlib import Path

import numpy as np
import pytest
import trimesh
from PIL import Image

from assetgen import asset


def upright(mesh: trimesh.Trimesh) -> trimesh.Trimesh:
    mesh.apply_transform(trimesh.transformations.rotation_matrix(-np.pi / 2, [1, 0, 0]))
    return mesh


def figure_mesh() -> trimesh.Trimesh:
    head = trimesh.creation.icosphere(subdivisions=5, radius=0.25)
    head.apply_translation([0, 1.55, 0])
    body = upright(trimesh.creation.capsule(height=0.8, radius=0.3, count=[64, 64]))
    body.apply_translation([0, 0.9, 0])
    arms = trimesh.creation.capsule(height=1.1, radius=0.09, count=[32, 32])
    arms.apply_transform(trimesh.transformations.rotation_matrix(np.pi / 2, [0, 1, 0]))
    arms.apply_translation([0, 1.15, 0])
    legs = [upright(trimesh.creation.capsule(height=0.6, radius=0.12, count=[32, 32])) for _ in range(2)]
    legs[0].apply_translation([-0.15, 0.35, 0])
    legs[1].apply_translation([0.15, 0.35, 0])
    return trimesh.util.concatenate([head, body, arms, *legs])


def red_top_blue_bottom(size=(384, 512)) -> Image.Image:
    rgba = np.zeros((size[1], size[0], 4), np.uint8)
    rgba[: size[1] // 2] = [220, 30, 30, 255]
    rgba[size[1] // 2 :] = [30, 30, 220, 255]
    rgba[:, :40, 3] = 0
    rgba[:, -40:, 3] = 0
    return Image.fromarray(rgba)


def run_cli(*args) -> dict:
    out = subprocess.run(
        [sys.executable, "-m", "assetgen.cli", *args], capture_output=True, text=True
    )
    assert out.returncode == 0, out.stderr[-3000:]
    return json.loads(out.stdout)


@pytest.fixture
def shaped_asset(tmp_path: Path) -> Path:
    raw = tmp_path / "raw.glb"
    figure_mesh().export(raw)
    cutout = tmp_path / "cutout.png"
    red_top_blue_bottom().save(cutout)
    created = run_cli(
        "new", "fixture", "--prompt", "a test figure", "--work", str(tmp_path / "work"),
        "--set", "game.triangles=3000", "--set", "game.rig=humanoid",
    )
    folder = Path(created["dir"])
    asset.adopt(folder, "shape", {"raw.glb": raw})
    asset.adopt(folder, "cutout", {"cutout.png": cutout})
    return folder


def test_game_stage_makes_a_textured_rigged_glb_under_budget(shaped_asset: Path):
    result = run_cli("stage", "game", str(shaped_asset))

    game = result["stages"]["game"]
    assert game["status"] == "done"
    assert game["metrics"]["triangles"] <= 3000
    scene = trimesh.load(shaped_asset / "game.glb")
    mesh = next(iter(scene.geometry.values()))
    texture = np.asarray(mesh.visual.material.baseColorTexture.convert("RGB"))
    assert texture.shape[0] == texture.shape[1]
    top = mesh.visual.to_color().vertex_colors
    assert top is not None
    assert game["metrics"]["bones"] >= 15
    assert (shaped_asset / "preview_front.png").exists()


def test_texture_follows_the_concept_from_the_front(shaped_asset: Path):
    run_cli("stage", "game", str(shaped_asset))

    colours = run_cli("inspect", str(shaped_asset), "--colour-by-height")
    assert colours["top"][0] > colours["top"][2]
    assert colours["bottom"][2] > colours["bottom"][0]


def test_back_facing_surfaces_take_the_back_view(shaped_asset: Path):
    green = np.asarray(red_top_blue_bottom()).copy()
    green[..., :3] = [30, 200, 30]
    Image.fromarray(green).save(shaped_asset / "cutout_back.png")

    run_cli("stage", "game", str(shaped_asset))

    colours = run_cli("inspect", str(shaped_asset), "--colour-by-facing")
    assert colours["back"][1] > colours["back"][0] + 60
    assert colours["front"][1] < colours["front"][0] or colours["front"][1] < colours["front"][2]


def test_rerunning_a_stage_marks_the_later_ones_stale(shaped_asset: Path):
    run_cli("stage", "game", str(shaped_asset))

    asset.adopt(shaped_asset, "shape", {"raw.glb": shaped_asset / "raw.glb"})

    state = run_cli("show", str(shaped_asset))
    assert state["stages"]["shape"]["status"] == "done"
    assert state["stages"]["game"]["status"] == "stale"
