import sys
from pathlib import Path

import pytest
import torch
from PIL import Image

from assetsmith import asset
from assetsmith.stages import concept, main


class FakePipe:
    vae = type("Vae", (), {"to": lambda self, device: self, "enable_tiling": lambda self: None})()

    def __call__(self, **settings):
        return type("Out", (), {"images": torch.zeros(1, 4)})()


@pytest.fixture
def fake_models(monkeypatch):
    loads = {"encode": [], "denoiser": 0}

    def encode(name, repo, revision, prompts, quant):
        loads["encode"].append(list(prompts))
        return [torch.zeros(1) for _ in prompts]

    def load_denoiser(name, repo, revision, quant, dtype):
        loads["denoiser"] += 1
        return FakePipe()

    monkeypatch.setattr(concept, "encode", encode)
    monkeypatch.setattr(concept, "load_denoiser", load_denoiser)
    monkeypatch.setattr(concept, "decode", lambda pipe, name, latents: [Image.new("RGB", (8, 8)) for _ in latents])
    monkeypatch.setattr(concept, "DEVICE", "cpu")
    cpu_generator = torch.Generator
    monkeypatch.setattr(concept.torch, "Generator", lambda device: cpu_generator())
    concept.release()
    yield loads
    concept.release()


PARAMS = {"model": "flux2-klein-4b", "width": 64, "height": 64, "steps": 1, "seed": 7}


def test_redraws_with_new_seeds_reuse_the_loaded_denoiser(fake_models):
    for seed in (7, 8, 9):
        concept.generate_many({**PARAMS, "seed": seed}, ["a right side view"], None)

    assert fake_models["denoiser"] == 1


def test_a_prompt_already_encoded_is_not_encoded_again(fake_models):
    concept.generate_many(PARAMS, ["a shrine"], None)
    concept.generate_many(PARAMS, ["a shrine"], None)

    assert fake_models["encode"] == [["a shrine"]]


def test_warming_a_batch_encodes_every_prompt_in_one_encoder_load(fake_models):
    concept.warm(PARAMS, ["a shrine", "an axe", "a tile"])
    for prompt in ("a shrine", "an axe", "a tile"):
        concept.generate_many(PARAMS, [prompt], None)

    assert fake_models["encode"] == [["a shrine", "an axe", "a tile"]]
    assert fake_models["denoiser"] == 1


def test_a_batch_records_each_asset_and_a_failing_one_does_not_stop_the_rest(tmp_path: Path, monkeypatch):
    broken = asset.create(tmp_path, "broken", "a broken thing", "generic", [], None)
    fine = asset.create(tmp_path, "fine", "a fine thing", "generic", [], None)

    def run(folder, state, params):
        if folder == broken:
            raise RuntimeError("CUDA out of memory")
        Image.new("RGB", (8, 8)).save(folder / "concept.png")
        return {"model": "fake"}

    monkeypatch.setattr(sys, "argv", ["concept", str(broken), str(fine)])

    with pytest.raises(SystemExit) as exit_code:
        main("concept", run)

    assert exit_code.value.code == 1
    assert asset.load(broken)["stages"]["concept"]["status"] == "failed"
    assert "CUDA out of memory" in asset.load(broken)["stages"]["concept"]["metrics"]["error"]
    assert asset.load(fine)["stages"]["concept"]["status"] == "done"


def test_a_single_asset_still_fails_loudly(tmp_path: Path, monkeypatch):
    folder = asset.create(tmp_path, "broken", "a broken thing", "generic", [], None)
    monkeypatch.setattr(sys, "argv", ["concept", str(folder)])

    def run(folder, state, params):
        raise RuntimeError("CUDA out of memory")

    with pytest.raises(RuntimeError):
        main("concept", run)


class FakeVae:
    def __init__(self, events):
        self.events = events
        self.device = torch.device("cpu")

    def to(self, device):
        self.events.append(f"vae to {device}")
        return self

    def enable_tiling(self):
        self.events.append("vae tiling")


def test_the_vae_is_on_the_gpu_before_the_first_denoise(monkeypatch):
    events = []

    class Pipe:
        vae = FakeVae(events)

        def __call__(self, **settings):
            events.append("denoise")
            return type("Out", (), {"images": torch.zeros(1, 4)})()

    monkeypatch.setattr(
        concept, "encode", lambda name, repo, revision, prompts, quant: [torch.zeros(1) for _ in prompts]
    )
    monkeypatch.setattr(concept, "load_denoiser", lambda *args: Pipe())
    monkeypatch.setattr(concept, "decode", lambda pipe, name, latents: [Image.new("RGB", (8, 8)) for _ in latents])
    monkeypatch.setattr(concept, "DEVICE", "cpu")
    cpu_generator = torch.Generator
    monkeypatch.setattr(concept.torch, "Generator", lambda device: cpu_generator())
    concept.release()

    concept.generate_many(PARAMS, ["a tile"], Image.new("RGB", (8, 8)))
    concept.release()

    assert events.index("vae to cuda") < events.index("denoise")


def test_a_config_error_in_one_asset_is_recorded_and_the_batch_goes_on(tmp_path: Path, monkeypatch):
    broken = asset.create(tmp_path, "broken", "a broken thing", "generic", [], None)
    fine = asset.create(tmp_path, "fine", "a fine thing", "generic", [], None)

    def run(folder, state, params):
        if folder == broken:
            raise SystemExit("unknown concept model 'nope'")
        return {"model": "fake"}

    def warm_everything(assets):
        raise SystemExit("unknown concept model 'nope'")

    monkeypatch.setattr(sys, "argv", ["concept", str(broken), str(fine)])

    with pytest.raises(SystemExit) as exit_code:
        main("concept", run, warm_everything)

    assert exit_code.value.code == 1
    assert "unknown concept model" in asset.load(broken)["stages"]["concept"]["metrics"]["error"]
    assert asset.load(fine)["stages"]["concept"]["status"] == "done"


def test_no_folder_is_a_usage_error(monkeypatch):
    monkeypatch.setattr(sys, "argv", ["concept"])

    with pytest.raises(SystemExit) as exit_code:
        main("concept", lambda folder, state, params: {})

    assert "folder" in str(exit_code.value.code)
