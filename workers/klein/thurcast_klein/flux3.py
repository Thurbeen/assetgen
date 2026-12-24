import os
from collections.abc import Sequence
from dataclasses import dataclass
from importlib import metadata
from typing import Any

import torch
from PIL import Image

from .model import Canvas, Drawing, Loads, Variant

TOOLS = ("torch", "diffusers", "transformers", "accelerate", "pillow")
UPSAMPLER = "prompt_upsampler"
UPSAMPLER_COMPONENTS = ("prompt_upsampler", "prompt_upsampler_processor")


@dataclass(frozen=True)
class Pin:
    repo: str
    revision: str
    upsampler_revision: str


MODELS: dict[str, Pin] = {
    "flux-3-image-klein": Pin(
        "black-forest-labs/flux-3-image-klein",
        "3b767ff9b5261d71645e2ec49d87d298d955238d",
        "a57899549f8f6f64c6c4d88db30827d496ff76d0",
    ),
}


class Flux3Klein:
    def __init__(self, name: str) -> None:
        self._name = name
        self._pipe: Any = None
        self._loaded: Variant | None = None
        self._loads: Loads = {"encoder": 0, "denoiser": 0}
        self._captions: list[str] = []

    @property
    def revision(self) -> str:
        return self.revision_of(self._name)

    def revision_of(self, model: str) -> str:
        pin = MODELS[model]
        return f"{pin.repo}@{pin.revision}"

    def tool_versions(self) -> dict[str, str]:
        return {tool: metadata.version(tool) for tool in TOOLS}

    def loads(self) -> Loads:
        return {"encoder": self._loads["encoder"], "denoiser": self._loads["denoiser"]}

    def encode(self, variant: Variant, prompts: Sequence[str]) -> None:
        if variant.model != self._name:
            raise ValueError(f"this worker draws with {self._name}, the job asks for {variant.model}")

    def load(self, variant: Variant) -> None:
        if self._loaded == variant:
            return
        if self._loaded is not None:
            raise ValueError("this worker already holds the model for another variant: queue the variants apart")
        from diffusers.modular_pipelines.components_manager import ComponentsManager
        from diffusers.modular_pipelines.modular_pipeline import ModularPipeline

        pin = MODELS[self._name]
        manager = ComponentsManager()
        pipe = ModularPipeline.from_pretrained(pin.repo, revision=pin.revision, components_manager=manager)
        if not variant.rewrites_prompts:
            blocks = pipe.blocks
            blocks.sub_blocks.pop(UPSAMPLER)
            pipe = type(pipe)(blocks, pin.repo, components_manager=manager, revision=pin.revision)
        pipe.load_components(
            dtype={"vae": torch.float32, "default": getattr(torch, variant.dtype)},
            revision={**dict.fromkeys(UPSAMPLER_COMPONENTS, pin.upsampler_revision), "default": pin.revision},
        )
        absent = [name for name, component in pipe.components.items() if component is None]
        if absent:
            raise RuntimeError(f"{pin.repo} did not load whole: {', '.join(absent)}")
        manager.enable_auto_cpu_offload(device="cuda")
        os.environ.pop("HF_TOKEN", None)
        self._loads["denoiser"] += 1
        self._pipe = pipe
        self._loaded = variant

    def draw(self, variant: Variant, canvas: Canvas, drawings: Sequence[Drawing]) -> list[Image.Image]:
        torch.cuda.reset_peak_memory_stats()
        self._captions = []
        images: list[Image.Image] = []
        for drawing in drawings:
            references = {"image": list(drawing.references)} if drawing.references else {}
            drawn = self._pipe(
                prompt=drawing.prompt,
                **references,
                width=canvas.width,
                height=canvas.height,
                num_inference_steps=canvas.steps,
                generator=torch.Generator().manual_seed(drawing.seed),
                output=["images", "prompt"],
            )
            images.append(drawn["images"][0])
            if variant.rewrites_prompts:
                self._captions.append(drawn["prompt"])
        return images

    def captions(self) -> list[str]:
        return list(self._captions)

    def peak_vram_mib(self) -> int:
        mebibytes: int = round(torch.cuda.max_memory_allocated() / 2**20)
        return mebibytes

    def release(self) -> None:
        return None
