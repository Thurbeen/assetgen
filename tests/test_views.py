from pathlib import Path

import pytest
from PIL import Image

from assetgen import asset, profiles
from assetgen.stages import views


@pytest.fixture
def fake_flux(monkeypatch):
    calls = []

    def generate_many(params, prompts, reference):
        calls.append(prompts)
        return [Image.new("RGB", (8, 8), (i * 40, 0, 0)) for i, _ in enumerate(prompts)]

    monkeypatch.setattr(views.concept, "generate_many", generate_many)
    monkeypatch.setattr(views.torch.cuda, "reset_peak_memory_stats", lambda: None)
    monkeypatch.setattr(views.torch.cuda, "max_memory_allocated", lambda: 0)
    return calls


def asset_with_front(tmp_path: Path, profile: str, sides: list[str]) -> Path:
    folder = asset.create(tmp_path, "shrine", "a hellfire shrine", profile, [f"views.sides={sides!r}"], None)
    Image.new("RGB", (8, 8)).save(folder / "concept.png")
    return folder


def test_a_top_view_is_drawn_from_the_front_when_asked(tmp_path: Path, fake_flux):
    folder = asset_with_front(tmp_path, "generic", ["back", "top"])
    state = asset.load(folder)

    metrics = views.run(folder, state, state["params"]["views"])

    assert metrics["sides"] == ["back", "top"]
    assert (folder / "concept_top.png").is_file()
    assert not (folder / "concept_left.png").exists()
    assert "from directly above" in fake_flux[0][1]


def test_the_peon_dark_profile_keeps_every_view_prompt_and_its_style():
    params = profiles.load("peon-dark")

    for side in views.SIDES:
        assert params["views"][f"{side}_prompt"]
    assert "hellish" in params["concept"]["style"]
    assert "character" not in params["views"]["consistency"]
