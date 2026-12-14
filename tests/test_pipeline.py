import json
import os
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
    out = subprocess.run([sys.executable, "-m", "assetgen.cli", *args], capture_output=True, text=True, check=False)
    assert out.returncode == 0, out.stderr[-3000:]
    return json.loads(out.stdout)


@pytest.fixture
def shaped_asset(tmp_path: Path) -> Path:
    raw = tmp_path / "raw.glb"
    figure_mesh().export(raw)
    cutout = tmp_path / "cutout.png"
    red_top_blue_bottom().save(cutout)
    created = run_cli(
        "new",
        "fixture",
        "--prompt",
        "a test figure",
        "--work",
        str(tmp_path / "work"),
        "--profile",
        "detailed",
        "--set",
        "game.triangles=3000",
        "--set",
        "game.rig=humanoid",
    )
    folder = Path(created["dir"])
    asset.adopt(folder, "cutout", {"cutout.png": cutout})
    asset.adopt(folder, "shape", {"raw.glb": raw})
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


def run_cli_raw(*args) -> subprocess.CompletedProcess:
    return subprocess.run([sys.executable, "-m", "assetgen.cli", *args], capture_output=True, text=True, check=False)


def test_a_crashed_stage_is_recorded_as_failed_and_the_command_fails(shaped_asset: Path):
    (shaped_asset / "raw.glb").write_bytes(b"not a model")

    out = run_cli_raw("stage", "game", str(shaped_asset))

    assert out.returncode != 0
    assert "game" in out.stderr
    assert asset.load(shaped_asset)["stages"]["game"]["status"] == "failed"


def test_an_old_failure_does_not_fail_a_later_command(shaped_asset: Path):
    state = asset.load(shaped_asset)
    state["stages"]["concept"]["status"] = "failed"
    asset.save(shaped_asset, state)

    assert run_cli_raw("show", str(shaped_asset)).returncode == 0
    assert run_cli_raw("stage", "game", str(shaped_asset)).returncode == 0


def test_a_stage_refuses_inputs_from_a_stale_stage(shaped_asset: Path):
    out = run_cli_raw("stage", "game", str(shaped_asset), "--set", "shape.seed=7")

    assert out.returncode != 0
    assert "shape" in out.stderr and "stale" in out.stderr
    assert asset.load(shaped_asset)["stages"]["game"]["status"] != "done"


def test_an_unknown_param_is_refused(tmp_path: Path):
    out = run_cli_raw("new", "x", "--work", str(tmp_path), "--set", "game.triangle=6000")

    assert out.returncode != 0
    assert "game.triangle" in out.stderr and "triangles" in out.stderr
    assert not (tmp_path / "x").exists()


def test_a_stage_records_the_params_it_started_with(shaped_asset: Path):
    run_cli("stage", "game", str(shaped_asset), "--set", "game.triangles=2000")

    state = asset.load(shaped_asset)
    assert state["stages"]["game"]["params"]["triangles"] == 2000


def test_a_surface_behind_another_is_hidden_from_that_view():
    from assetgen.stages.game import visible

    grid = np.stack(np.meshgrid(np.linspace(-0.5, 0.5, 200), np.linspace(0, 1, 200)), -1).reshape(-1, 2)
    near = np.column_stack([grid[:, 0], np.full(len(grid), -0.4), grid[:, 1]])
    far = near + [0, 0.8, 0]
    texels = np.array([[[0.0, -0.4, 0.5], [0.0, 0.4, 0.5]]])

    from_front = visible(texels, np.concatenate([near, far]), "front")
    from_back = visible(texels, np.concatenate([near, far]), "back")

    assert from_front.tolist() == [[1.0, 0.0]]
    assert from_back.tolist() == [[0.0, 1.0]]


def test_an_inside_out_mesh_still_takes_the_back_view_on_its_back(shaped_asset: Path):
    inside_out = figure_mesh()
    inside_out.invert()
    inside_out.export(shaped_asset / "raw.glb")
    asset.adopt(shaped_asset, "shape", {"raw.glb": shaped_asset / "raw.glb"})
    green = np.asarray(red_top_blue_bottom()).copy()
    green[..., :3] = [30, 200, 30]
    Image.fromarray(green).save(shaped_asset / "cutout_back.png")

    run_cli("stage", "game", str(shaped_asset))

    colours = run_cli("inspect", str(shaped_asset), "--colour-by-facing")
    assert colours["back"][1] > colours["back"][0] + 60


def test_a_new_crash_replaces_an_earlier_failure(shaped_asset: Path):
    state = asset.load(shaped_asset)
    asset.record(shaped_asset, "game", "failed", {"error": "an earlier failure"}, 0.0, state["params"]["game"])
    (shaped_asset / "raw.glb").write_bytes(b"not a model")

    run_cli_raw("stage", "game", str(shaped_asset))

    error = asset.load(shaped_asset)["stages"]["game"]["metrics"]["error"]
    assert "earlier" not in error
    assert error.startswith("exit code")


def wait_for_stage_process(folder: Path, stage: str, seconds: float = 30) -> None:
    import time

    wanted = f"assetgen.stages.{stage}\0{folder}".encode()
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        for cmdline in Path("/proc").glob("[0-9]*/cmdline"):
            try:
                if wanted in cmdline.read_bytes():
                    time.sleep(1)
                    return
            except OSError:
                continue
        time.sleep(0.1)
    raise AssertionError(f"no {stage} stage process started")


def test_an_interrupted_stage_is_recorded_as_failed(shaped_asset: Path):
    import signal

    process = subprocess.Popen(
        [sys.executable, "-m", "assetgen.cli", "stage", "game", str(shaped_asset)],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
    )
    wait_for_stage_process(shaped_asset, "game")
    os.killpg(process.pid, signal.SIGINT)
    process.wait(timeout=60)

    game = asset.load(shaped_asset)["stages"]["game"]
    assert game["status"] == "failed"
    assert "interrupted" in game["metrics"]["error"]


def test_a_palette_asset_is_faceted_with_one_flat_colour_per_face(shaped_asset: Path):
    run_cli("stage", "game", str(shaped_asset), "--set", "game.triangles=800", "--set", "game.colours=6")

    mesh = next(iter(trimesh.load(shaped_asset / "game.glb", process=False).geometry.values()))
    assert len(mesh.faces) <= 800
    palette = np.asarray(mesh.visual.material.baseColorTexture.convert("RGB")).reshape(-1, 3)
    assert len(np.unique(palette, axis=0)) <= 6
    per_corner = mesh.visual.to_color().vertex_colors[mesh.faces][..., :3]
    assert (per_corner == per_corner[:, :1]).all()
    colours = run_cli("inspect", str(shaped_asset), "--colour-by-height")
    assert colours["top"][0] > colours["top"][2]
    assert colours["bottom"][2] > colours["bottom"][0]


def test_a_normal_map_baked_from_the_raw_mesh_ships_in_the_glb(shaped_asset: Path):
    run_cli("stage", "game", str(shaped_asset), "--set", "game.triangles=600", "--set", "game.normal_map=true")

    mesh = next(iter(trimesh.load(shaped_asset / "game.glb", process=False).geometry.values()))
    assert len(mesh.faces) <= 600
    normals = np.asarray(mesh.visual.material.normalTexture.convert("RGB"), dtype=float)
    assert normals[..., 2].mean() > 200
    assert normals[..., :2].std() > 2


def test_an_outline_shell_ships_in_the_glb_and_follows_the_rig(shaped_asset: Path):
    result = run_cli("stage", "game", str(shaped_asset), "--set", "game.triangles=600", "--set", "game.outline=0.01")

    game = result["stages"]["game"]["metrics"]
    assert game["triangles"] <= 600
    assert game["outline_triangles"] == game["triangles"]
    gltf = trimesh.load(shaped_asset / "game.glb", process=False)
    outline = [g for g in gltf.geometry.values() if g.visual.material.name == "outline"]
    assert outline and not outline[0].visual.material.doubleSided
    assert game["unweighted_vertices"] == 0
    assert game["weighting"] == "bone heat"


def test_the_outline_only_shows_around_the_silhouette_in_the_previews(shaped_asset: Path):
    run_cli("stage", "game", str(shaped_asset), "--set", "game.triangles=600", "--set", "game.outline=0.01")

    preview = np.asarray(Image.open(shaped_asset / "preview_front.png").convert("RGBA"), dtype=float)
    body = preview[preview[..., 3] > 250][..., :3]
    assert (body.max(axis=1) > 60).mean() > 0.6


def test_an_agreeing_right_view_halves_at_most_a_clashing_left_views_score(shaped_asset: Path):
    green = np.asarray(red_top_blue_bottom()).copy()
    green[..., :3] = [30, 200, 30]
    Image.fromarray(green).save(shaped_asset / "cutout_left.png")
    run_cli("stage", "game", str(shaped_asset), "--set", "game.texture_median=0")
    left_only = asset.load(shaped_asset)["stages"]["game"]["metrics"]["view_disagreement"]

    red_top_blue_bottom().save(shaped_asset / "cutout_right.png")
    run_cli("stage", "game", str(shaped_asset), "--set", "game.texture_median=0")
    with_right = asset.load(shaped_asset)["stages"]["game"]["metrics"]["view_disagreement"]

    assert with_right > left_only * 0.35


def test_views_that_disagree_on_colour_score_a_higher_view_disagreement(shaped_asset: Path):
    red_top_blue_bottom().save(shaped_asset / "cutout_left.png")
    run_cli("stage", "game", str(shaped_asset))
    agreeing = asset.load(shaped_asset)["stages"]["game"]["metrics"]["view_disagreement"]

    green = np.asarray(red_top_blue_bottom()).copy()
    green[..., :3] = [30, 200, 30]
    Image.fromarray(green).save(shaped_asset / "cutout_left.png")
    run_cli("stage", "game", str(shaped_asset))
    clashing = asset.load(shaped_asset)["stages"]["game"]["metrics"]["view_disagreement"]

    assert clashing > agreeing + 10


def test_the_texture_median_removes_speckles_from_a_noisy_view(shaped_asset: Path):
    noisy = np.asarray(red_top_blue_bottom()).copy()
    salt = np.random.default_rng(5).random(noisy.shape[:2]) < 0.05
    noisy[salt & (noisy[..., 3] > 0), :3] = 255
    Image.fromarray(noisy).save(shaped_asset / "cutout.png")

    def white_texels(median: int) -> int:
        run_cli("stage", "game", str(shaped_asset), "--set", f"game.texture_median={median}")
        texture = np.asarray(Image.open(shaped_asset / "texture.png").convert("RGB"))
        return int((texture.min(axis=-1) > 230).sum())

    assert white_texels(5) < white_texels(0) / 4


def test_an_even_texture_median_is_refused_by_name(shaped_asset: Path):
    out = run_cli_raw("stage", "game", str(shaped_asset), "--set", "game.texture_median=4")

    assert out.returncode != 0
    assert "game.texture_median" in asset.load(shaped_asset)["stages"]["game"]["metrics"]["error"]


def test_a_palette_asset_reports_no_uv_coverage(shaped_asset: Path):
    result = run_cli("stage", "game", str(shaped_asset), "--set", "game.colours=6")

    assert result["stages"]["game"]["metrics"]["uv_coverage"] is None


def test_a_surface_no_view_faces_takes_its_colour_from_well_seen_neighbours(shaped_asset: Path):
    box = trimesh.creation.box(extents=[0.6, 1.8, 0.8])
    for _ in range(4):
        box = box.subdivide()
    box.export(shaped_asset / "raw.glb")
    asset.adopt(shaped_asset, "shape", {"raw.glb": shaped_asset / "raw.glb"})
    front = np.zeros((512, 384, 4), np.uint8)
    front[:, 40:-40] = [220, 30, 30, 255]
    front[:50, 40:-40] = [30, 200, 30, 255]
    Image.fromarray(front).save(shaped_asset / "cutout.png")
    plain = front.copy()
    plain[:50, 40:-40] = [220, 30, 30, 255]
    for side in ("back", "left", "right"):
        Image.fromarray(plain).save(shaped_asset / f"cutout_{side}.png")

    run_cli(
        "stage",
        "game",
        str(shaped_asset),
        "--set",
        "game.rig=none",
        "--set",
        "game.texture_median=0",
        "--set",
        "game.smooth=0",
    )

    mesh = next(iter(trimesh.load(shaped_asset / "game.glb", process=False).geometry.values()))
    top = mesh.face_normals[:, 1] > 0.9
    corners = mesh.visual.to_color().vertex_colors[mesh.faces[top]][..., :3].reshape(-1, 3).astype(float)
    assert len(corners) > 30
    assert corners[:, 0].mean() > corners[:, 1].mean(), corners.mean(axis=0)


def test_decimating_a_dense_mesh_to_a_tiny_budget_keeps_its_height(shaped_asset: Path):
    dense = figure_mesh().subdivide().subdivide()
    v = dense.vertices
    off_axis = np.hypot(v[:, 0], v[:, 2])
    tip = (v[:, 1] > 1.7) & (off_axis < 0.08)
    v[tip, 1] += 0.4 * (1 - off_axis[tip] / 0.08)
    dense.vertices = v
    dense.export(shaped_asset / "raw.glb")
    asset.adopt(shaped_asset, "shape", {"raw.glb": shaped_asset / "raw.glb"})

    result = run_cli("stage", "game", str(shaped_asset), "--set", "game.triangles=300", "--set", "game.rig=none")

    game = result["stages"]["game"]["metrics"]
    assert game["triangles"] <= 300
    assert game["height_m"] > 0.97 * 1.8


def test_zero_shape_candidates_is_refused_by_name(shaped_asset: Path):
    out = run_cli_raw("stage", "shape", str(shaped_asset), "--set", "shape.candidates=0")

    assert out.returncode != 0
    assert "shape.candidates" in asset.load(shaped_asset)["stages"]["shape"]["metrics"]["error"]
