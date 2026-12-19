import json
from pathlib import Path

import pytest
from PIL import Image

from assetsmith import asset
from assetsmith.stages import concept, views

EXAMPLE = Path(__file__).parents[1] / "examples" / "tabletop"
VIEW_RULES = {
    "front": "from the front",
    "back": "from directly behind",
    "left": "strict side profile of its left side",
    "right": "strict side profile of its right side",
    "top": "from directly above",
}
POSE_RULES = {"scout": "rig-ready T pose", "dung-beetle": "rig-ready rest pose", "toad-guard": "rig-ready rest pose"}
SHADOW_RULE = "No cast shadow on the ground"
SIDES_OF = {
    "scout": ["back", "left", "right"],
    "dung-beetle": ["left", "right", "top"],
    "toad-guard": ["back", "left", "right"],
    "coin-token": ["top"],
    "paper-lamp": ["left"],
}


@pytest.fixture
def drawn(monkeypatch):
    prompts = []

    def generate_many(params, asked, reference):
        prompts.extend(asked)
        return [Image.new("RGB", (8, 8)) for _ in asked]

    monkeypatch.setattr(concept, "generate_many", generate_many)
    monkeypatch.setattr(concept, "warm", lambda params, asked: None)
    monkeypatch.setattr(concept.torch.cuda, "reset_peak_memory_stats", lambda: None)
    monkeypatch.setattr(concept.torch.cuda, "max_memory_allocated", lambda: 0)
    monkeypatch.setattr(views, "faces_opposite", lambda left, right: True)
    return prompts


def example_assets() -> list[dict]:
    return json.loads((EXAMPLE / "assets.json").read_text())


@pytest.mark.parametrize("entry", example_assets(), ids=lambda entry: entry["id"])
def test_every_prompt_of_an_example_asset_carries_its_view_rule_and_pose_rule(tmp_path: Path, drawn, entry):
    folder = asset.create(
        tmp_path,
        entry["id"],
        entry["prompt"],
        "generic",
        [],
        None,
        project=EXAMPLE / "project.json",
        kind=entry["kind"],
    )

    state = asset.load(folder)
    concept.run(folder, state, state["params"]["concept"])
    state = asset.load(folder)
    metrics = views.run(folder, state, state["params"]["views"])

    assert metrics["sides"] == SIDES_OF[entry["id"]]
    assert len(drawn) == 1 + len(SIDES_OF[entry["id"]])
    for view, prompt in zip(["front", *SIDES_OF[entry["id"]]], drawn):
        assert VIEW_RULES[view] in prompt, (view, prompt)
        assert SHADOW_RULE in prompt, (view, prompt)
        pose = POSE_RULES.get(entry["id"])
        if pose:
            assert pose in prompt, (view, prompt)
        else:
            assert "rig-ready" not in prompt, (view, prompt)


def test_a_redraw_of_a_source_image_carries_the_front_rule_and_the_edit_style(tmp_path: Path, drawn):
    source = tmp_path / "source.png"
    Image.new("RGB", (8, 8)).save(source)
    folder = asset.create(
        tmp_path,
        "scout",
        "A small scout meeple",
        "generic",
        [],
        source,
        project=EXAMPLE / "project.json",
        kind="meeple",
    )
    state = asset.load(folder)

    concept.run(folder, state, state["params"]["concept"])

    assert drawn[0].startswith("Redraw this subject alone as a clean board-game miniature")
    assert VIEW_RULES["front"] in drawn[0]
    assert POSE_RULES["scout"] in drawn[0]


def test_an_asset_override_keyed_by_a_name_that_is_not_a_slug_still_applies(tmp_path: Path, drawn):
    config = json.loads((EXAMPLE / "project.json").read_text())
    config.pop("$schema")
    config["assets"] = {"paper_lamp": {"views": ["left"]}}
    project = tmp_path / "project.json"
    project.write_text(json.dumps(config))
    folder = asset.create(
        tmp_path, "paper_lamp", "A flat paper lamp", "generic", [], None, project=project, kind="lamp"
    )
    Image.new("RGB", (8, 8)).save(folder / "concept.png")
    state = asset.load(folder)

    metrics = views.run(folder, state, state["params"]["views"])

    assert metrics["sides"] == ["left"]
