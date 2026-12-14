from pathlib import Path

import torch
from PIL import Image

from .. import asset
from . import concept, main

SIDES = ("back", "left", "right")


def run(folder: Path, out: Path, state: dict, params: dict) -> dict:
    wanted = [side for side in SIDES if side in params.get("sides", SIDES)]
    if not wanted:
        return {"sides": []}
    settings = {**state["params"]["concept"], **params, "model": "flux2-klein-4b"}
    torch.cuda.reset_peak_memory_stats()
    front = Image.open(asset.path(folder, "concept.png")).convert("RGB")
    prompts = [f"{params[f'{side}_prompt']} {params['consistency']} {state['prompt']}".strip() for side in wanted]
    images = concept.generate_many(settings, prompts, front)
    for side, image in zip(wanted, images):
        image.save(out / f"concept_{side}.png")
    return {
        **concept.pinned(settings["model"]),
        "sides": wanted,
        "prompts": prompts,
        "peak_vram_gib": round(torch.cuda.max_memory_allocated() / 2**30, 2),
    }


if __name__ == "__main__":
    main("views", run)
