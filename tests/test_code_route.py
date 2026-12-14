import base64
import json
import re
import subprocess
import sys
import textwrap
from pathlib import Path

import pytest
from PIL import Image

CLIPS = {"idle", "walk", "attack", "hit", "death"}


def run_cli_raw(*args) -> subprocess.CompletedProcess:
    return subprocess.run([sys.executable, "-m", "assetgen.cli", *args], capture_output=True, text=True, check=False)


def run_cli(*args) -> dict:
    out = run_cli_raw(*args)
    assert out.returncode == 0, out.stderr[-3000:]
    return json.loads(out.stdout)


def run_blender_script(path: Path, source: str) -> None:
    path.write_text(textwrap.dedent(source))
    out = subprocess.run([sys.executable, str(path)], capture_output=True, text=True, check=False)
    assert out.returncode == 0, out.stderr[-3000:]


def embedded_glbs(html: str) -> list[bytes]:
    return [base64.b64decode(b) for b in re.findall(r"data:model/gltf-binary;base64,([A-Za-z0-9+/=]+)", html)]


def test_a_scaffolded_code_asset_runs_model_review_and_page(tmp_path: Path):
    created = run_cli("new", "goblin", "--route", "code", "--prompt", "a goblin", "--work", str(tmp_path))
    folder = Path(created["dir"])

    assert created["route"] == "code"
    assert list(created["stages"]) == ["concept", "model", "review"]
    assert (folder / "model.py").exists()

    model = run_cli("stage", "model", str(folder))["stages"]["model"]
    assert model["status"] == "done", model
    metrics = model["metrics"]
    assert (folder / "model.glb").exists()
    assert metrics["bones"] >= 16
    assert metrics["parts"] >= 6
    assert 0 < metrics["triangles"] <= 10000
    assert set(metrics["clips"]) == CLIPS

    review = run_cli("stage", "review", str(folder))["stages"]["review"]
    assert review["status"] == "done", review
    for view in ("front", "three_quarter", "side", "back"):
        assert Image.open(folder / f"review_{view}.png").size[0] > 0
    for clip in CLIPS:
        sheet = Image.open(folder / f"clip_{clip}.png")
        assert sheet.size[0] >= sheet.size[1] * 5
    assert set(review["metrics"]["clips"]) == CLIPS

    page = tmp_path / "goblin.html"
    run_cli("page", str(folder), "--out", str(page), "--extra", f"old={folder / 'model.glb'}")
    html = page.read_text()
    assert "importmap" in html and "three@0.187.0" in html
    glbs = embedded_glbs(html)
    assert len(glbs) == 2 and all(g[:4] == b"glTF" for g in glbs)
    assert "old" in html


def test_a_game_generator_writing_elsewhere_and_shared_clips_are_reviewed(tmp_path: Path):
    game = tmp_path / "game"
    generator = game / "tools/blender/kin/brute.py"
    generator.parent.mkdir(parents=True)
    generator.write_text(
        textwrap.dedent(
            """
            import sys
            from pathlib import Path
            from assetgen import parts

            parts.reset()
            rig = parts.humanoid_armature()
            body = parts.blob("body", (0, 0, 0.9), (0.3, 0.25, 0.4), parts.toon("#c04040"))
            parts.bind(body, rig, "chest")
            head = parts.blob("head", (0, 0, 1.5), (0.2, 0.2, 0.2), parts.toon("#e0b080"))
            parts.bind(head, rig, "head")
            parts.clip(rig, "stride", 12, {"head": [(0, (0, 0, 0)), (6, (20, 0, 0)), (12, (0, 0, 0))]})
            out = Path(sys.argv[1]).parents[1] / "game/assets/models/kin/brute.glb"
            out.parent.mkdir(parents=True, exist_ok=True)
            parts.export(out)
            """
        )
    )
    shared = game / "assets/models/kin/shared"
    shared.mkdir(parents=True)
    for library, bone in (("anim_upper", "shoulder.R"), ("anim_legs", "thigh.L")):
        run_blender_script(
            tmp_path / f"{library}.py",
            f"""
            from assetgen import parts

            parts.reset()
            rig = parts.humanoid_armature()
            for clip in ("swing", "stride"):
                parts.clip(rig, clip, 12, {{"{bone}": [(0, (0, 0, 0)), (6, (60, 0, 0)), (12, (0, 0, 0))]}})
            parts.export("{shared / library}.glb")
            """,
        )

    created = run_cli(
        "new", "brute", "--route", "code", "--profile", "peon-kin", "--work", str(tmp_path / "work"),
        "--set", f"paths.game={game}",
    )  # fmt: skip
    folder = Path(created["dir"])

    model = run_cli("stage", "model", str(folder))["stages"]["model"]
    assert model["status"] == "done", model
    assert (folder / "model.glb").read_bytes() == (game / "assets/models/kin/brute.glb").read_bytes()
    assert model["metrics"]["parts"] == 2
    assert model["metrics"]["clips"] == ["stride"]

    review = run_cli("stage", "review", str(folder))["stages"]["review"]
    assert review["status"] == "done", review
    clips = review["metrics"]["clips"]
    assert set(clips) == {"swing", "stride"}
    assert clips["swing"]["sources"] == ["anim_upper", "anim_legs"]
    assert clips["stride"]["sources"] == ["model"]
    assert (folder / "clip_swing.png").exists() and (folder / "clip_stride.png").exists()


def test_the_image_route_stays_the_default(tmp_path: Path):
    created = run_cli("new", "lamp", "--prompt", "a lamp", "--work", str(tmp_path))

    assert created["route"] == "image"
    assert list(created["stages"]) == ["concept", "views", "cutout", "shape", "game"]
    assert not (Path(created["dir"]) / "model.py").exists()


def test_a_model_stage_without_a_game_path_names_the_missing_param(tmp_path: Path):
    created = run_cli("new", "brute", "--route", "code", "--profile", "peon-kin", "--work", str(tmp_path))

    out = run_cli_raw("stage", "model", created["dir"])

    assert out.returncode != 0
    assert "paths.game" in out.stderr


@pytest.mark.parametrize("route", ["image", "code"])
def test_a_route_refuses_stages_of_the_other_route(tmp_path: Path, route: str):
    created = run_cli("new", "x", "--route", route, "--work", str(tmp_path))
    foreign = "game" if route == "code" else "model"

    out = run_cli_raw("stage", foreign, created["dir"])

    assert out.returncode != 0
    assert route in out.stderr
