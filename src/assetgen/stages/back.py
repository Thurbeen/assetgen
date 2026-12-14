from pathlib import Path

import torch
from PIL import Image

from . import concept, main


def run(folder: Path, state: dict, params: dict) -> dict:
    back = folder / "concept_back.png"
    if not params.get("enabled", True):
        back.unlink(missing_ok=True)
        return {"skipped": True}
    settings = {**state["params"]["concept"], **params, "model": "flux2-klein-4b"}
    torch.cuda.reset_peak_memory_stats()
    front = Image.open(folder / "concept.png").convert("RGB")
    concept.generate(settings, params["prompt"], front).save(back)
    return {
        "model": settings["model"],
        "prompt": params["prompt"],
        "peak_vram_gib": round(torch.cuda.max_memory_allocated() / 2**30, 2),
    }


if __name__ == "__main__":
    main("back", run)
