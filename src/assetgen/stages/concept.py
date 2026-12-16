import gc
from pathlib import Path

import torch
from PIL import Image

from .. import project
from . import main

MODELS = {
    "flux2-klein-4b": ("black-forest-labs/FLUX.2-klein-4B", "e7b7dc27f91deacad38e78976d1f2b499d76a294"),
    "z-image-turbo": ("Tongyi-MAI/Z-Image-Turbo", "f332072aa78be7aecdf3ee76d5c247082da564a6"),
}


def run(folder: Path, state: dict, params: dict) -> dict:
    source = state.get("source_image")
    reference = Image.open(folder / source).convert("RGB") if source else None
    if reference and params.get("redraw") is False:
        reference.save(folder / "concept.png")
        return {"model": "none", "redrawn": False}
    prompt = prompt_for(state, params, reference is not None)
    torch.cuda.reset_peak_memory_stats()
    image = generate(params, prompt, reference)
    image.save(folder / "concept.png")
    return {
        "model": params["model"],
        "revision": MODELS[params["model"]][1],
        "prompt": prompt,
        "peak_vram_gib": round(torch.cuda.max_memory_allocated() / 2**30, 2),
    }


def warm_batch(planned: list[tuple[dict, str]]) -> None:
    groups: dict[tuple, tuple[dict, list[str]]] = {}
    for params, prompt in planned:
        key = (params["model"], params.get("encoder_quant", "int8"))
        groups.setdefault(key, (params, []))[1].append(prompt)
    for params, prompts in groups.values():
        warm(params, prompts)


def planned_prompts(assets: list[tuple[Path, dict]]) -> None:
    planned = []
    for _, state in assets:
        params = state["params"]["concept"]
        editing = bool(state.get("source_image")) and params.get("redraw") is not False
        if editing or not state.get("source_image"):
            planned.append((params, prompt_for(state, params, editing)))
    warm_batch(planned)


def prompt_for(state: dict, params: dict, editing: bool) -> str:
    built = project.prompts(state)
    if built:
        return built["redraw" if editing else "concept"]
    return compose_prompt(state["prompt"], params, editing)


def compose_prompt(prompt: str, params: dict, editing: bool) -> str:
    style = params["edit_style"] if editing else params["style"]
    return f"{style} {prompt}".strip() if editing else f"{prompt}. {style}"


def generate(params: dict, prompt: str, reference: Image.Image | None) -> Image.Image:
    return generate_many(params, [prompt], reference)[0]


DEVICE = "cuda"
LOADED: dict = {"embeds": {}, "denoiser": None, "denoiser_key": None}


def release() -> None:
    LOADED["embeds"].clear()
    release_denoiser()


def release_denoiser() -> None:
    LOADED["denoiser"] = LOADED["denoiser_key"] = None
    gc.collect()
    if torch.cuda.is_available():
        torch.cuda.empty_cache()


def model_for(params: dict) -> tuple[str, str, str]:
    name = params["model"]
    if name not in MODELS:
        raise SystemExit(f"unknown concept model {name!r}; models: {', '.join(MODELS)}")
    return name, *MODELS[name]


def warm(params: dict, prompts: list[str]) -> list[torch.Tensor]:
    name, repo, revision = model_for(params)
    quant = params.get("encoder_quant", "int8")
    key = lambda prompt: (name, revision, quant, prompt)
    missing = list(dict.fromkeys(p for p in prompts if key(p) not in LOADED["embeds"]))
    if missing:
        release_denoiser()
        for prompt, embed in zip(missing, encode(name, repo, revision, missing, quant)):
            LOADED["embeds"][key(prompt)] = embed.cpu()
    return [LOADED["embeds"][key(p)] for p in prompts]


def denoiser(name: str, repo: str, revision: str, quant: str, dtype: torch.dtype):
    key = (name, revision, quant, dtype)
    if LOADED["denoiser_key"] != key:
        release_denoiser()
        pipe = load_denoiser(name, repo, revision, quant, dtype)
        vae_on_gpu(pipe.vae)
        LOADED["denoiser"], LOADED["denoiser_key"] = pipe, key
    return LOADED["denoiser"]


def vae_on_gpu(vae) -> None:
    vae.to("cuda")
    vae.enable_tiling()
    vae.tile_sample_min_size = 512
    vae.tile_latent_min_size = 512 // 8


def generate_many(
    params: dict, prompts: list[str], reference: Image.Image | list[Image.Image] | None
) -> list[Image.Image]:
    name, repo, revision = model_for(params)
    if reference is not None and name != "flux2-klein-4b":
        raise SystemExit('redrawing a source image needs concept.model = "flux2-klein-4b"')
    embeds = warm(params, prompts)
    dtype = getattr(torch, params.get("dtype", "float16"))
    pipe = denoiser(name, repo, revision, params.get("quant", "nf4"), dtype)
    settings = {"width": params["width"], "height": params["height"], "num_inference_steps": params["steps"]}
    if name == "flux2-klein-4b":
        settings["guidance_scale"] = 1.0
        if reference is not None:
            references = reference if isinstance(reference, list) else [reference]
            settings["image"] = [fit(image, params["width"], params["height"]) for image in references]
    else:
        settings["guidance_scale"] = 0.0
    latents = []
    for embed in embeds:
        generator = torch.Generator("cuda").manual_seed(params["seed"])
        latents.append(
            pipe(
                **settings, prompt_embeds=embed.to(DEVICE, dtype), generator=generator, output_type="latent"
            ).images.cpu()
        )
    return decode(pipe, name, latents)


def decode(pipe, name: str, latents: list[torch.Tensor]) -> list[Image.Image]:
    vae, processor = pipe.vae, pipe.image_processor
    images = []
    for latent in latents:
        latent = latent.to("cuda", vae.dtype)
        if name == "z-image-turbo":
            latent = latent / vae.config.scaling_factor + vae.config.shift_factor
        with torch.no_grad():
            image = vae.decode(latent, return_dict=False)[0]
        images.append(processor.postprocess(image, output_type="pil")[0])
    return images


def fit(image: Image.Image, width: int, height: int) -> Image.Image:
    image = image.copy()
    image.thumbnail((width, height))
    return image


def quantization(quant: str, library: str, compute=torch.bfloat16):
    if quant == "none":
        return None
    if library == "transformers":
        from transformers import BitsAndBytesConfig
    else:
        from diffusers import BitsAndBytesConfig
    if quant == "int8":
        return BitsAndBytesConfig(load_in_8bit=True)
    return BitsAndBytesConfig(load_in_4bit=True, bnb_4bit_quant_type="nf4", bnb_4bit_compute_dtype=compute)


def pipeline_class(name: str):
    from diffusers import Flux2KleinPipeline, ZImagePipeline

    return Flux2KleinPipeline if name == "flux2-klein-4b" else ZImagePipeline


def encode(name: str, repo: str, revision: str, prompts: list[str], quant: str) -> list[torch.Tensor]:
    from transformers import AutoModelForCausalLM, AutoTokenizer

    tokenizer = AutoTokenizer.from_pretrained(repo, subfolder="tokenizer", revision=revision)
    encoder = AutoModelForCausalLM.from_pretrained(
        repo,
        subfolder="text_encoder",
        revision=revision,
        dtype=torch.bfloat16,
        quantization_config=quantization(quant, "transformers"),
        device_map="cuda",
    )
    pipe = pipeline_class(name).from_pretrained(
        repo,
        revision=revision,
        text_encoder=encoder,
        tokenizer=tokenizer,
        transformer=None,
        vae=None,
    )
    embeds = []
    with torch.no_grad():
        for prompt in prompts:
            if name == "flux2-klein-4b":
                embed, _ = pipe.encode_prompt(prompt, device="cuda")
            else:
                embed, _ = pipe.encode_prompt(prompt, device="cuda", do_classifier_free_guidance=False)
            embeds.append(embed)
    del pipe, encoder
    gc.collect()
    torch.cuda.empty_cache()
    return embeds


def load_denoiser(name: str, repo: str, revision: str, quant: str, dtype: torch.dtype):
    from diffusers import AutoModel

    transformer = AutoModel.from_pretrained(
        repo,
        subfolder="transformer",
        revision=revision,
        torch_dtype=dtype,
        quantization_config=quantization(quant, "diffusers", dtype),
        device_map="cuda",
    )
    pipe = pipeline_class(name).from_pretrained(
        repo,
        revision=revision,
        transformer=transformer,
        text_encoder=None,
        tokenizer=None,
        torch_dtype=dtype,
    )
    return pipe


if __name__ == "__main__":
    main("concept", run, planned_prompts)
