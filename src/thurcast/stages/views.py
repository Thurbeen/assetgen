from pathlib import Path

import numpy as np
import torch
from PIL import Image, ImageOps

from .. import project
from . import concept, main

SIDES = ("back", "left", "right", "top")


def settings_for(state: dict, params: dict) -> dict:
    return {**state["params"]["concept"], **params, "model": "flux2-klein-4b"}


def prompts_for(state: dict, params: dict) -> dict[str, str]:
    built = project.prompts(state)
    if built:
        return built["views"]
    wanted = [side for side in SIDES if side in params.get("sides", SIDES)]
    return {side: side_prompt(params, side, state["prompt"]) for side in wanted}


def planned_prompts(assets: list[tuple[Path, dict]]) -> None:
    planned = []
    for _, state in assets:
        params = state["params"]["views"]
        planned += [(settings_for(state, params), prompt) for prompt in prompts_for(state, params).values()]
    concept.warm_batch(planned)


def run(folder: Path, state: dict, params: dict) -> dict:
    prompts = prompts_for(state, params)
    wanted = list(prompts)
    for side in SIDES:
        if side not in wanted:
            (folder / f"concept_{side}.png").unlink(missing_ok=True)
    if not wanted:
        return {"sides": []}
    settings = settings_for(state, params)
    torch.cuda.reset_peak_memory_stats()
    front = Image.open(folder / "concept.png").convert("RGB")
    concept.warm(settings, list(prompts.values()))
    shaped = {
        side: Image.open(folder / params[f"{side}_shape"]).convert("RGB")
        for side in wanted
        if params.get(f"{side}_shape")
    }
    plain = [side for side in wanted if side not in shaped]
    images = (
        dict(zip(plain, concept.generate_many(settings, [prompts[side] for side in plain], front))) if plain else {}
    )
    for side, shape in shaped.items():
        images[side] = concept.generate_many(settings, [prompts[side]], [front, shape])[0]
    images = {side: images[side] for side in wanted}
    metrics = {}
    if "left" in images and "right" in images:
        right_reference = [front, shaped["right"]] if "right" in shaped else front
        metrics = redraw_right_until_opposite(
            settings, prompts["right"], right_reference, images, params.get("facing_redraws", 2)
        )
    for side, image in images.items():
        image.save(folder / f"concept_{side}.png")
    return {
        "model": settings["model"],
        "revision": concept.MODELS[settings["model"]][1],
        "sides": wanted,
        "prompts": {f"concept_{side}.png": prompt for side, prompt in prompts.items()},
        **metrics,
        "peak_vram_gib": round(torch.cuda.max_memory_allocated() / 2**30, 2),
    }


def side_prompt(params: dict, side: str, prompt: str) -> str:
    return f"{params[f'{side}_prompt']} {params['consistency']} {prompt}".strip()


def redraw_right_until_opposite(
    settings: dict, prompt: str, reference: Image.Image | list[Image.Image], images: dict, limit: int
) -> dict:
    redraws = 0
    while not faces_opposite(images["left"], images["right"]) and redraws < limit:
        redraws += 1
        retry = {**settings, "seed": settings["seed"] + redraws}
        images["right"] = concept.generate_many(retry, [prompt], reference)[0]
    return {"right_redraws": redraws, "sides_face_opposite": faces_opposite(images["left"], images["right"])}


def faces_opposite(left: Image.Image, right: Image.Image) -> bool:
    left_mask, right_mask = silhouette(left), silhouette(right)
    same = np.abs(left_mask - right_mask).mean()
    mirrored = np.abs(left_mask - right_mask[:, ::-1]).mean()
    return bool(mirrored < same)


def silhouette(image: Image.Image) -> np.ndarray:
    grey = np.asarray(ImageOps.grayscale(image).resize((96, 128)), dtype=np.float32)
    background = np.median(np.concatenate([grey[0], grey[-1], grey[:, 0], grey[:, -1]]))
    return (np.abs(grey - background) > 24).astype(np.float32)


if __name__ == "__main__":
    main("views", run, planned_prompts)
