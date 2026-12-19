from pathlib import Path

import pytest
from PIL import Image

from assetsmith import asset, profiles
from assetsmith.stages import views


@pytest.fixture
def fake_flux(monkeypatch):
    calls = []

    def generate_many(params, prompts, reference):
        calls.append(prompts)
        return [Image.new("RGB", (8, 8), (i * 40, 0, 0)) for i, _ in enumerate(prompts)]

    monkeypatch.setattr(views.concept, "generate_many", generate_many)
    monkeypatch.setattr(views.concept, "warm", lambda params, prompts: None)
    monkeypatch.setattr(views.torch.cuda, "reset_peak_memory_stats", lambda: None)
    monkeypatch.setattr(views.torch.cuda, "max_memory_allocated", lambda: 0)
    return calls


def asset_with_front(tmp_path: Path, profile: str, sides: list[str]) -> Path:
    folder = asset.create(tmp_path, "lantern", "a stone lantern", profile, [f"views.sides={sides!r}"], None)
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


def test_the_subject_profile_keeps_every_view_prompt_and_its_style():
    params = profiles.load("subject")

    for side in views.SIDES:
        assert params["views"][f"{side}_prompt"]
    assert "One subject alone" in params["concept"]["style"]
    assert "character" not in params["views"]["consistency"]


def facing_left(size=(40, 60)) -> Image.Image:
    image = Image.new("RGB", size, (200, 200, 200))
    for x in range(4, 14):
        for y in range(10, 50):
            image.putpixel((x, y), (20, 20, 20))
    for x in range(14, 22):
        for y in range(10, 50):
            image.putpixel((x, y), (20, 20, 20))
    return image


def test_a_right_view_facing_the_same_way_as_the_left_one_is_redrawn(tmp_path: Path, monkeypatch):
    left = facing_left()
    drawn = []

    def generate_many(params, prompts, reference):
        drawn.append((params["seed"], len(prompts)))
        if len(prompts) == 2:
            return [left, left]
        return [left.transpose(Image.Transpose.FLIP_LEFT_RIGHT)]

    monkeypatch.setattr(views.concept, "generate_many", generate_many)
    monkeypatch.setattr(views.concept, "warm", lambda params, prompts: None)
    monkeypatch.setattr(views.torch.cuda, "reset_peak_memory_stats", lambda: None)
    monkeypatch.setattr(views.torch.cuda, "max_memory_allocated", lambda: 0)
    folder = asset_with_front(tmp_path, "generic", ["left", "right"])
    state = asset.load(folder)

    metrics = views.run(folder, state, state["params"]["views"])

    right = Image.open(folder / "concept_right.png")
    assert right.getpixel((35, 30)) == (20, 20, 20)
    assert metrics["right_redraws"] == 1
    assert metrics["sides_face_opposite"] is True
    assert drawn[1][0] == drawn[0][0] + 1


def test_side_prompts_name_the_image_edge_they_face():
    for profile in ("generic", "subject"):
        params = profiles.load(profile)["views"]
        assert "left edge of the image" in params["left_prompt"]
        assert "right edge of the image" in params["right_prompt"]


def test_a_side_with_a_shape_image_is_drawn_from_the_front_and_that_shape(tmp_path: Path, monkeypatch):
    references = []

    def generate_many(params, prompts, reference):
        references.append(reference)
        return [Image.new("RGB", (8, 8)) for _ in prompts]

    monkeypatch.setattr(views.concept, "generate_many", generate_many)
    monkeypatch.setattr(views.concept, "warm", lambda params, prompts: None)
    monkeypatch.setattr(views.torch.cuda, "reset_peak_memory_stats", lambda: None)
    monkeypatch.setattr(views.torch.cuda, "max_memory_allocated", lambda: 0)
    folder = asset_with_front(tmp_path, "generic", ["left", "top"])
    Image.new("RGB", (8, 8), (9, 9, 9)).save(folder / "top_shape.png")
    asset.set_params(folder, ["views.top_shape=top_shape.png"])
    state = asset.load(folder)

    views.run(folder, state, state["params"]["views"])

    assert [type(r) for r in references] == [Image.Image, list]
    assert references[1][1].getpixel((0, 0)) == (9, 9, 9)


def test_a_redrawn_right_view_keeps_its_shape_image(tmp_path: Path, monkeypatch):
    left = facing_left()
    references = []

    def generate_many(params, prompts, reference):
        references.append(reference)
        if not isinstance(reference, list):
            return [left for _ in prompts]
        if len(references) == 2:
            return [left]
        return [left.transpose(Image.Transpose.FLIP_LEFT_RIGHT)]

    monkeypatch.setattr(views.concept, "generate_many", generate_many)
    monkeypatch.setattr(views.concept, "warm", lambda params, prompts: None)
    monkeypatch.setattr(views.torch.cuda, "reset_peak_memory_stats", lambda: None)
    monkeypatch.setattr(views.torch.cuda, "max_memory_allocated", lambda: 0)
    folder = asset_with_front(tmp_path, "generic", ["left", "right"])
    Image.new("RGB", (8, 8), (9, 9, 9)).save(folder / "right_shape.png")
    asset.set_params(folder, ["views.right_shape=right_shape.png"])
    state = asset.load(folder)

    metrics = views.run(folder, state, state["params"]["views"])

    assert metrics["right_redraws"] == 1
    assert isinstance(references[2], list)
    assert references[2][1].getpixel((0, 0)) == (9, 9, 9)


def test_each_view_records_the_prompt_that_drew_it(tmp_path: Path, fake_flux):
    folder = asset_with_front(tmp_path, "generic", ["back", "top"])
    state = asset.load(folder)

    metrics = views.run(folder, state, state["params"]["views"])

    assert metrics["prompts"] == {
        "concept_back.png": fake_flux[0][0],
        "concept_top.png": fake_flux[0][1],
    }
