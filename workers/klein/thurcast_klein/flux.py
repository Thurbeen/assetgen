import gc
from collections.abc import Sequence
from dataclasses import dataclass
from importlib import metadata
from pathlib import Path
from typing import Any

import torch
from PIL import Image

from .model import DEFAULT_MODEL, Canvas, Drawing, Loads, Variant

REPO = "black-forest-labs/FLUX.2-klein-base-4B"
REVISION = "a3b4f4849157f664bdbc776fd7453c2783562f4d"
DEVICE = "cuda"


@dataclass(frozen=True)
class Pin:
    repo: str
    revision: str
    guidance_scale: float


MODELS: dict[str, Pin] = {
    "klein-base-4b": Pin(REPO, REVISION, 4.0),
    "klein-4b": Pin("black-forest-labs/FLUX.2-klein-4B", "e7b7dc27f91deacad38e78976d1f2b499d76a294", 1.0),
}
NEGATIVE_PROMPT = ""
VAE_TILE = 512
VAE_SCALE = 8
EMBEDS_KEPT = 128
TOOLS = ("torch", "diffusers", "transformers", "bitsandbytes", "accelerate", "pillow")

EmbedKey = tuple[str, str, str]


def fit(image: Image.Image, width: int, height: int) -> Image.Image:
    fitted = image.copy()
    fitted.thumbnail((width, height))
    return fitted


def quantization(quant: str, library: str, compute: Any = torch.bfloat16) -> Any:
    if quant == "none":
        return None
    if library == "transformers":
        from transformers import BitsAndBytesConfig
    else:
        from diffusers import BitsAndBytesConfig
    if quant == "int8":
        return BitsAndBytesConfig(load_in_8bit=True)
    return BitsAndBytesConfig(load_in_4bit=True, bnb_4bit_quant_type="nf4", bnb_4bit_compute_dtype=compute)


def free_gpu_memory() -> None:
    gc.collect()
    if torch.cuda.is_available():
        torch.cuda.empty_cache()


class Flux2Klein:
    def __init__(self) -> None:
        self._embeds: dict[EmbedKey, Any] = {}
        self._denoiser: Any = None
        self._denoiser_of: Variant | None = None
        self._loads: Loads = {"encoder": 0, "denoiser": 0}
        self._adapter: Path | None = None

    @property
    def revision(self) -> str:
        return self.revision_of(DEFAULT_MODEL)

    def holds(self, model: str) -> bool:
        return model in MODELS

    def revision_of(self, model: str) -> str:
        pin = MODELS[model]
        return f"{pin.repo}@{pin.revision}"

    def tool_versions(self) -> dict[str, str]:
        return {tool: metadata.version(tool) for tool in TOOLS}

    def loads(self) -> Loads:
        return {"encoder": self._loads["encoder"], "denoiser": self._loads["denoiser"]}

    def encode(self, variant: Variant, prompts: Sequence[str]) -> None:
        wanted = [
            (variant.model, variant.encoder_quant, prompt) for prompt in dict.fromkeys([*prompts, NEGATIVE_PROMPT])
        ]
        missing = [key for key in wanted if key not in self._embeds]
        if not missing:
            return
        self._release_denoiser()
        self._forget_embeds_beyond(EMBEDS_KEPT - len(missing), keep=set(wanted))
        embeds = self._encode_alone([prompt for _, _, prompt in missing], variant)
        for key, embed in zip(missing, embeds, strict=True):
            self._embeds[key] = embed.cpu()

    def embedding(self, variant: Variant, prompt: str) -> Any:
        return self._embeds[(variant.model, variant.encoder_quant, prompt)]

    def use_adapter(self, adapter: Path | None) -> None:
        if adapter == self._adapter or self._denoiser is None:
            return
        if self._adapter is not None:
            self._denoiser.unload_lora_weights()
        if adapter is not None:
            self._denoiser.load_lora_weights(str(adapter), adapter_name="adapter")
        self._adapter = adapter

    def _forget_embeds_beyond(self, kept: int, keep: set[EmbedKey]) -> None:
        for key in [key for key in self._embeds if key not in keep]:
            if len(self._embeds) <= max(kept, 0):
                return
            del self._embeds[key]

    def _encode_alone(self, prompts: list[str], variant: Variant) -> list[Any]:
        from diffusers import Flux2KleinPipeline
        from transformers import AutoModelForCausalLM, AutoTokenizer

        self._loads["encoder"] += 1
        pin = MODELS[variant.model]
        tokenizer = AutoTokenizer.from_pretrained(pin.repo, subfolder="tokenizer", revision=pin.revision)
        encoder = AutoModelForCausalLM.from_pretrained(
            pin.repo,
            subfolder="text_encoder",
            revision=pin.revision,
            dtype=torch.bfloat16,
            quantization_config=quantization(variant.encoder_quant, "transformers"),
            device_map="cuda",
        )
        pipe = Flux2KleinPipeline.from_pretrained(
            pin.repo,
            revision=pin.revision,
            text_encoder=encoder,
            tokenizer=tokenizer,
            transformer=None,
            vae=None,
        )
        embeds = []
        with torch.no_grad():
            for prompt in prompts:
                embed, _ = pipe.encode_prompt(prompt, device=torch.device("cuda"))
                embeds.append(embed)
        del pipe, encoder
        free_gpu_memory()
        return embeds

    def load(self, variant: Variant) -> None:
        if self._denoiser_of == variant:
            return
        from diffusers import AutoModel, Flux2KleinPipeline

        self._release_denoiser()
        self._loads["denoiser"] += 1
        dtype = getattr(torch, variant.dtype)
        pin = MODELS[variant.model]
        transformer = AutoModel.from_pretrained(
            pin.repo,
            subfolder="transformer",
            revision=pin.revision,
            torch_dtype=dtype,
            quantization_config=quantization(variant.quant, "diffusers", dtype),
            device_map="cuda",
        )
        pipe = Flux2KleinPipeline.from_pretrained(
            pin.repo,
            revision=pin.revision,
            transformer=transformer,
            text_encoder=None,
            tokenizer=None,
            torch_dtype=dtype,
        )
        pipe.vae.to("cuda")
        pipe.vae.enable_tiling()
        pipe.vae.tile_sample_min_size = VAE_TILE
        pipe.vae.tile_latent_min_size = VAE_TILE // VAE_SCALE
        self._denoiser, self._denoiser_of, self._adapter = pipe, variant, None

    def draw(self, variant: Variant, canvas: Canvas, drawings: Sequence[Drawing]) -> list[Image.Image]:
        self.load(variant)
        torch.cuda.reset_peak_memory_stats()
        pipe = self._denoiser
        dtype = getattr(torch, variant.dtype)
        latents = []
        for drawing in drawings:
            settings: dict[str, Any] = {
                "width": canvas.width,
                "height": canvas.height,
                "num_inference_steps": canvas.steps,
                "guidance_scale": MODELS[variant.model].guidance_scale,
            }
            if drawing.references:
                settings["image"] = [fit(image, canvas.width, canvas.height) for image in drawing.references]
            embed = self.embedding(variant, drawing.prompt)
            negative = self.embedding(variant, NEGATIVE_PROMPT)
            generator = torch.Generator("cuda").manual_seed(drawing.seed)
            drawn = pipe(
                **settings,
                prompt_embeds=embed.to(DEVICE, dtype),
                negative_prompt_embeds=negative.to(DEVICE, dtype),
                generator=generator,
                output_type="latent",
            )
            latents.append(drawn.images.cpu())
        return [self._decode(latent) for latent in latents]

    def _decode(self, latent: Any) -> Image.Image:
        vae, processor = self._denoiser.vae, self._denoiser.image_processor
        with torch.no_grad():
            decoded = vae.decode(latent.to("cuda", vae.dtype), return_dict=False)[0]
        image: Image.Image = processor.postprocess(decoded, output_type="pil")[0]
        return image

    def captions(self) -> list[str]:
        return []

    def peak_vram_mib(self) -> int:
        mebibytes: int = round(torch.cuda.max_memory_allocated() / 2**20)
        return mebibytes

    def release(self) -> None:
        self._release_denoiser()

    def _release_denoiser(self) -> None:
        self._denoiser = self._denoiser_of = self._adapter = None
        free_gpu_memory()
