import base64
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import textwrap
from pathlib import Path

import pytest
from PIL import Image

from assetgen import asset

CLIPS = {"idle", "walk", "attack", "hit", "death"}
REPO = Path(__file__).resolve().parents[1]


def run_cli_raw(*args) -> subprocess.CompletedProcess:
    return subprocess.run([sys.executable, "-m", "assetgen.cli", *args], capture_output=True, text=True, check=False)


def run_cli(*args) -> dict:
    out = run_cli_raw(*args)
    assert out.returncode == 0, out.stderr[-3000:]
    return json.loads(out.stdout)


def run_cli_env(env: dict, *args) -> dict:
    out = subprocess.run(
        [sys.executable, "-m", "assetgen.cli", *args], capture_output=True, text=True, check=False, env=env
    )
    assert out.returncode == 0, out.stderr[-3000:]
    return json.loads(out.stdout)


def run_blender_script(path: Path, source: str) -> None:
    path.write_text(textwrap.dedent(source))
    out = subprocess.run([sys.executable, str(path)], capture_output=True, text=True, check=False)
    assert out.returncode == 0, out.stderr[-3000:]


def embedded_glbs(html: str) -> list[bytes]:
    return [base64.b64decode(b) for b in re.findall(r"data:model/gltf-binary;base64,([A-Za-z0-9+/=]+)", html)]


def test_a_scaffolded_code_asset_runs_model_review_and_page(tmp_path: Path):
    created = run_cli("new", "goblin", "--route", "code", "--prompt", "a goblin", "--root", str(tmp_path))
    folder = Path(created["dir"])

    assert folder == tmp_path / "default" / "goblin"
    assert created["project"] == "default"
    assert created["route"] == "code"
    assert list(created["stages"]) == ["concept", "model", "review"]
    assert (folder / "model.py").exists()

    model = run_cli("stage", "model", str(folder))["stages"]["model"]
    assert model["status"] == "done", model
    metrics = model["metrics"]
    assert (folder / "model" / "model.glb").exists()
    assert (folder / "model" / "model.log").exists()
    assert metrics["bones"] >= 16
    assert metrics["parts"] >= 6
    assert 0 < metrics["triangles"] <= 10000
    assert set(metrics["clips"]) == CLIPS

    review = run_cli("stage", "review", "default/goblin", "--root", str(tmp_path))["stages"]["review"]
    assert review["status"] == "done", review
    for view in ("front", "three_quarter", "side", "back"):
        assert Image.open(folder / "review" / f"review_{view}.png").size[0] > 0
    for clip in CLIPS:
        sheet = Image.open(folder / "review" / f"clip_{clip}.png")
        assert sheet.size[0] >= sheet.size[1] * 5
    assert set(review["metrics"]["clips"]) == CLIPS
    assert {p.parent.name for p in folder.rglob("*.png")} == {"review"}

    page = Path(
        run_cli("page", "goblin", "--root", str(tmp_path), "--extra", f"old={folder / 'model/model.glb'}")["page"]
    )
    assert page == folder / "page" / "page.html"
    html = page.read_text()
    assert "importmap" in html and "three@0.187.0" in html
    models = json.loads(re.search(r"const MODELS = (\{.*?\});", html)[1])
    assert list(models) == ["goblin", "old"]
    glbs = embedded_glbs(html)
    assert len(glbs) == 2 and all(g[:4] == b"glTF" for g in glbs)
    assert sorted(p.name for p in folder.iterdir()) == ["asset.json", "model", "model.py", "page", "review"]


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def test_the_manifest_fingerprints_every_output_and_verify_catches_tampering(tmp_path: Path):
    folder = Path(run_cli("new", "imp", "--route", "code", "--root", str(tmp_path))["dir"])
    run_cli("stage", "model", str(folder))
    run_cli("stage", "review", str(folder))
    run_cli("page", str(folder))

    state = json.loads((folder / "asset.json").read_text())
    commit = subprocess.run(
        ["git", "rev-parse", "HEAD"], capture_output=True, text=True, cwd=REPO, check=True
    ).stdout.strip()
    assert state["provenance"]["assetgen"]["commit"] == commit
    assert isinstance(state["provenance"]["assetgen"]["dirty"], bool)
    assert state["provenance"]["bpy"].startswith("5.")
    model = state["stages"]["model"]
    assert model["files"]["model/model.glb"] == sha256(folder / "model" / "model.glb")
    assert "model/model.log" in model["files"]
    script = model["inputs"]["model.py"]
    assert script["sha256"] == sha256(folder / "model.py")
    review = state["stages"]["review"]["files"]
    assert set(review) == {f"review/{p.name}" for p in (folder / "review").iterdir()}
    assert state["page"]["files"]["page/page.html"] == sha256(folder / "page" / "page.html")

    assert run_cli("verify", str(folder)) == {"ok": True, "mismatched": [], "missing": []}

    moved = tmp_path / "moved elsewhere" / "imp"
    moved.parent.mkdir()
    shutil.move(folder, moved)
    assert run_cli("verify", str(moved)) == {"ok": True, "mismatched": [], "missing": []}
    folder = moved

    (folder / "review" / "review_front.png").write_bytes(b"tampered")
    (folder / "review" / "clip_idle.png").unlink()
    out = run_cli_raw("verify", str(folder))
    assert out.returncode != 0
    assert json.loads(out.stdout) == {
        "ok": False,
        "mismatched": ["review/review_front.png"],
        "missing": ["review/clip_idle.png"],
    }


def test_the_data_root_defaults_to_the_xdg_data_home(tmp_path: Path):
    env = {**os.environ, "XDG_DATA_HOME": str(tmp_path / "xdg")}
    env.pop("ASSETGEN_DATA", None)
    created = run_cli_env(env, "new", "lamp")
    assert Path(created["dir"]) == tmp_path / "xdg" / "assetgen" / "default" / "lamp"

    env["ASSETGEN_DATA"] = str(tmp_path / "data")
    created = run_cli_env(env, "new", "lamp", "--project", "props")
    assert Path(created["dir"]) == tmp_path / "data" / "props" / "lamp"
    assert run_cli_env(env, "show", "props/lamp")["project"] == "props"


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
            out = Path(sys.argv[1]).parents[2] / "game/assets/models/kin/brute.glb"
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
        "new", "brute", "--route", "code", "--profile", "peon-kin", "--root", str(tmp_path / "work"),
        "--set", f"paths.game={game}",
    )  # fmt: skip
    folder = Path(created["dir"])
    assert folder == tmp_path / "work" / "peon-dark" / "brute"

    model = run_cli("stage", "model", str(folder))["stages"]["model"]
    assert model["status"] == "done", model
    assert (folder / "model" / "model.glb").read_bytes() == (game / "assets/models/kin/brute.glb").read_bytes()
    assert model["metrics"]["parts"] == 2
    assert model["metrics"]["clips"] == ["stride"]

    review = run_cli("stage", "review", str(folder))["stages"]["review"]
    assert review["status"] == "done", review
    clips = review["metrics"]["clips"]
    assert set(clips) == {"swing", "stride"}
    assert clips["swing"]["sources"] == ["anim_upper", "anim_legs"]
    assert clips["stride"]["sources"] == ["model"]
    assert (folder / "review" / "clip_swing.png").exists() and (folder / "review" / "clip_stride.png").exists()
    sources = review["inputs"]
    for library in ("anim_upper", "anim_legs"):
        path = shared / f"{library}.glb"
        assert sources[str(path)]["sha256"] == hashlib.sha256(path.read_bytes()).hexdigest()


def test_the_image_route_stays_the_default(tmp_path: Path):
    created = run_cli("new", "lamp", "--prompt", "a lamp", "--root", str(tmp_path))

    assert created["route"] == "image"
    assert list(created["stages"]) == ["concept", "views", "cutout", "shape", "game"]
    assert not (Path(created["dir"]) / "model.py").exists()


def test_a_model_stage_without_a_game_path_names_the_missing_param(tmp_path: Path):
    created = run_cli("new", "brute", "--route", "code", "--profile", "peon-kin", "--root", str(tmp_path))

    out = run_cli_raw("stage", "model", created["dir"])

    assert out.returncode != 0
    assert "paths.game" in out.stderr


@pytest.mark.parametrize("route", ["image", "code"])
def test_a_route_refuses_stages_of_the_other_route(tmp_path: Path, route: str):
    created = run_cli("new", "x", "--route", route, "--root", str(tmp_path))
    foreign = "game" if route == "code" else "model"

    out = run_cli_raw("stage", foreign, created["dir"])

    assert out.returncode != 0
    assert route in out.stderr


def test_a_project_root_from_the_user_config_holds_its_assets_directly(tmp_path: Path):
    home = tmp_path / "peon assets"
    config = tmp_path / "my config" / "config.toml"
    config.parent.mkdir()
    config.write_text(f'[projects.peon-dark]\nroot = "{home}"\n')
    env = {**os.environ, "ASSETGEN_CONFIG": str(config), "ASSETGEN_DATA": str(tmp_path / "data root")}

    folder = Path(run_cli_env(env, "new", "imp", "--route", "code", "--project", "peon-dark")["dir"])
    assert folder == home / "imp"
    assert run_cli_env(env, "stage", "model", "peon-dark/imp")["stages"]["model"]["status"] == "done"
    assert run_cli_env(env, "stage", "review", "imp")["stages"]["review"]["status"] == "done"
    assert Path(run_cli_env(env, "page", "imp")["page"]) == home / "imp" / "page" / "page.html"
    assert run_cli_env(env, "verify", "imp")["ok"]
    assert (home / "imp" / "review" / "review_front.png").exists()

    other = Path(run_cli_env(env, "new", "lamp")["dir"])
    assert other == tmp_path / "data root" / "default" / "lamp"

    once = tmp_path / "one off"
    assert (
        Path(run_cli_env(env, "new", "imp", "--project", "peon-dark", "--root", str(once))["dir"])
        == once / "peon-dark" / "imp"
    )


def test_a_stage_never_clears_files_it_did_not_write(tmp_path: Path):
    folder = Path(run_cli("new", "imp", "--route", "code", "--root", str(tmp_path))["dir"])
    run_cli("stage", "model", str(folder))
    foreign = folder / "review" / "someone_elses.png"
    foreign.parent.mkdir(exist_ok=True)
    foreign.write_bytes(b"not assetgen's")

    out = run_cli_raw("stage", "review", str(folder))

    assert out.returncode != 0
    assert "someone_elses.png" in out.stderr
    assert foreign.read_bytes() == b"not assetgen's"
    run_cli("stage", "model", str(folder))
    assert (folder / "model" / "model.glb").exists()


def test_a_stage_never_clears_an_own_file_that_was_changed_since(tmp_path: Path):
    folder = Path(run_cli("new", "imp", "--route", "code", "--root", str(tmp_path))["dir"])
    run_cli("stage", "model", str(folder))
    edited = folder / "model" / "model.glb"
    edited.write_bytes(b"edited by another tool")

    out = run_cli_raw("stage", "model", str(folder))

    assert out.returncode != 0
    assert "model/model.glb" in out.stderr
    assert edited.read_bytes() == b"edited by another tool"


def test_a_stage_never_clears_a_symlink_it_did_not_write(tmp_path: Path):
    folder = Path(run_cli("new", "imp", "--route", "code", "--root", str(tmp_path))["dir"])
    run_cli("stage", "model", str(folder))
    link = folder / "model" / "dangling.glb"
    link.symlink_to(tmp_path / "nowhere.glb")

    out = run_cli_raw("stage", "model", str(folder))

    assert out.returncode != 0
    assert "dangling.glb" in out.stderr
    assert link.is_symlink()


def test_new_refuses_a_folder_that_already_holds_files(tmp_path: Path):
    folder = tmp_path / "default" / "imp"
    folder.mkdir(parents=True)
    (folder / "model.py").write_text("someone else's generator")
    image = tmp_path / "concept.png"
    Image.new("RGB", (4, 4)).save(image)

    out = run_cli_raw("new", "imp", "--route", "code", "--image", str(image), "--root", str(tmp_path))

    assert out.returncode != 0
    assert str(folder) in out.stderr
    assert sorted(p.name for p in folder.iterdir()) == ["model.py"]
    assert (folder / "model.py").read_text() == "someone else's generator"


def test_new_accepts_an_empty_existing_folder(tmp_path: Path):
    folder = tmp_path / "default" / "imp"
    folder.mkdir(parents=True)

    assert Path(run_cli("new", "imp", "--route", "code", "--root", str(tmp_path))["dir"]) == folder


def test_a_changed_path_marks_the_stages_that_resolve_it_stale(tmp_path: Path):
    folder = Path(
        run_cli("new", "brute", "--route", "code", "--profile", "peon-kin", "--root", str(tmp_path),
                "--set", "paths.game=/game")["dir"]
    )  # fmt: skip
    state = json.loads((folder / "asset.json").read_text())
    for stage in ("concept", "model", "review"):
        state["stages"][stage]["status"] = "done"
    (folder / "asset.json").write_text(json.dumps(state))

    asset.set_params(folder, ["paths.game=/other"])

    stages = run_cli("show", str(folder))["stages"]
    assert {name: stage["status"] for name, stage in stages.items()} == {
        "concept": "done",
        "model": "stale",
        "review": "stale",
    }


def test_a_folder_in_the_working_directory_does_not_shadow_a_catalogued_asset(tmp_path: Path):
    root = tmp_path / "root"
    folder = Path(run_cli("new", "imp", "--route", "code", "--root", str(root))["dir"])
    elsewhere = tmp_path / "elsewhere"
    (elsewhere / "imp").mkdir(parents=True)

    out = subprocess.run(
        [sys.executable, "-m", "assetgen.cli", "show", "imp", "--root", str(root)],
        capture_output=True, text=True, check=False, cwd=elsewhere,
    )  # fmt: skip

    assert out.returncode == 0, out.stderr
    assert Path(json.loads(out.stdout)["dir"]) == folder


def test_an_ambiguous_asset_name_lists_its_candidates(tmp_path: Path):
    first = run_cli("new", "imp", "--route", "code", "--project", "a", "--root", str(tmp_path))["dir"]
    second = run_cli("new", "imp", "--route", "code", "--project", "b", "--root", str(tmp_path))["dir"]

    out = run_cli_raw("show", "imp", "--root", str(tmp_path))

    assert out.returncode != 0
    assert "imp is ambiguous" in out.stderr
    assert "a/imp" in out.stderr and "b/imp" in out.stderr
    assert first in out.stderr and second in out.stderr


def test_review_warns_about_a_clip_that_drives_no_bone_of_the_model(tmp_path: Path):
    library = tmp_path / "tails.glb"
    run_blender_script(
        tmp_path / "tails.py",
        f"""
        from assetgen import parts

        parts.reset()
        rig = parts.armature("rig", {{"tail": (None, (0, 0, 0), (0, 0, 0.3))}})
        parts.clip(rig, "wag", 12, {{"tail": [(0, (0, 0, 0)), (6, (0, 0, 40)), (12, (0, 0, 0))]}})
        parts.export("{library}")
        """,
    )
    created = run_cli(
        "new", "imp", "--route", "code", "--root", str(tmp_path / "root"),
        "--set", f'review.clip_sources=["{library}"]',
    )  # fmt: skip
    run_cli("stage", "model", created["dir"])

    review = run_cli("stage", "review", created["dir"])["stages"]["review"]

    clips = review["metrics"]["clips"]
    assert clips["wag"]["bones_matched"] == 0
    assert clips["walk"]["bones_matched"] > 0
    assert review["metrics"]["warnings"] == [
        "clip wag drives no bone of the model; its bone names do not match the rig"
    ]


def test_page_refuses_an_extra_named_like_the_asset(tmp_path: Path):
    folder = Path(run_cli("new", "imp", "--route", "code", "--root", str(tmp_path))["dir"])
    run_cli("stage", "model", str(folder))

    out = run_cli_raw("page", str(folder), "--extra", f"imp={folder / 'model/model.glb'}")

    assert out.returncode != 0
    assert "--extra" in out.stderr and "imp" in out.stderr
    assert not (folder / "page").exists()
