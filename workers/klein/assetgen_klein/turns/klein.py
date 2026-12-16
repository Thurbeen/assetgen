import json
import random
import shutil
import tempfile
from importlib import metadata
from pathlib import Path
from typing import Any

import torch
from PIL import Image

from ..flux import REPO, REVISION, Flux2Klein, free_gpu_memory, quantization
from ..model import VARIANTS, Canvas, Drawing
from .train import LORA_TARGETS, Pair, Settings, fitted

BASE = "black-forest-labs/FLUX.2-klein-base-4B"
BASE_REVISION = "a3b4f4849157f664bdbc776fd7453c2783562f4d"
SAMPLE_STEPS = 28
SAMPLE_GUIDANCE = 4.0
DTYPE = torch.float16
TOOLS = ("torch", "diffusers", "transformers", "peft", "bitsandbytes", "accelerate")


class KleinTrainer:
    revision = f"{BASE}@{BASE_REVISION}"

    def __init__(self) -> None:
        self._examples: list[dict[str, Any]] = []
        self._pipe: Any = None
        self._optimizer: Any = None
        self._scaler: Any = None
        self._settings: Settings | None = None
        self._negative: Any = None
        self._captions: dict[str, Any] = {}

    def tools(self) -> dict[str, str]:
        return {tool: metadata.version(tool) for tool in TOOLS}

    def prepare(self, pairs: list[Pair], shown: Pair, settings: Settings) -> None:
        from diffusers import AutoModel, Flux2KleinPipeline
        from peft import LoraConfig

        self._settings = settings
        encoder, variant = Flux2Klein(), VARIANTS["default"]
        captions = sorted({pair.caption for pair in [*pairs, shown]}) + [""]
        encoder.encode(variant, captions)
        self._captions = {caption: encoder.embedding(variant, caption) for caption in captions}
        self._negative = self._captions[""]
        del encoder
        free_gpu_memory()
        pipe = Flux2KleinPipeline.from_pretrained(
            REPO, revision=REVISION, transformer=None, text_encoder=None, tokenizer=None, torch_dtype=torch.float32
        )
        pipe.register_to_config(is_distilled=False)
        pipe.vae.to("cuda")
        self._examples = [self._example(pipe, pair) for pair in pairs]
        pipe.vae.to(DTYPE)
        transformer = AutoModel.from_pretrained(
            BASE,
            subfolder="transformer",
            revision=BASE_REVISION,
            torch_dtype=DTYPE,
            quantization_config=quantization("nf4", "diffusers", DTYPE),
            device_map="cuda",
        )
        transformer.add_adapter(
            LoraConfig(
                r=settings.rank,
                lora_alpha=settings.rank,
                init_lora_weights="gaussian",
                target_modules=LORA_TARGETS,
            )
        )
        for parameter in transformer.parameters():
            if parameter.requires_grad:
                parameter.data = parameter.data.float()
        transformer.enable_gradient_checkpointing()
        transformer.train()
        pipe.transformer = transformer
        self._pipe = pipe
        trained = [parameter for parameter in transformer.parameters() if parameter.requires_grad]
        self._optimizer = torch.optim.AdamW(trained, lr=settings.learning_rate, weight_decay=1e-4)
        self._scaler = torch.amp.GradScaler("cuda")
        torch.cuda.reset_peak_memory_stats()

    def _example(self, pipe: Any, pair: Pair) -> dict[str, Any]:
        assert self._settings is not None
        target = fitted(Image.open(pair.target), self._settings.resolution)
        source = fitted(Image.open(pair.source), self._settings.resolution)
        return {
            "pair": pair,
            "target": self._latent(pipe, target),
            "source": self._latent(pipe, source),
        }

    @staticmethod
    def _latent(pipe: Any, image: Image.Image) -> Any:
        pixels = pipe.image_processor.preprocess(image, height=image.height, width=image.width, resize_mode="crop")
        with torch.no_grad():
            return pipe._encode_vae_image(pixels.to("cuda", torch.float32), generator=None).to("cpu", DTYPE)

    def step(self, index: int) -> float:
        from diffusers import Flux2KleinPipeline as Pipe

        example = random.choice(self._examples)
        transformer = self._pipe.transformer
        target = example["target"].to("cuda")
        source = example["source"].to("cuda")
        target_ids = Pipe._prepare_latent_ids(target).to("cuda")
        source_tokens, source_ids = Pipe._pack_latents(source), Pipe._prepare_image_ids([source]).to("cuda")
        clean = Pipe._pack_latents(target)
        noise = torch.randn_like(clean)
        sigma = torch.sigmoid(torch.randn((1,), device="cuda")).to(DTYPE)
        noisy = (1 - sigma.view(1, 1, 1)) * clean + sigma.view(1, 1, 1) * noise
        embed = self._captions[example["pair"].caption].to("cuda", DTYPE)
        with torch.autocast("cuda", dtype=DTYPE):
            predicted = transformer(
                hidden_states=torch.cat([noisy, source_tokens], dim=1),
                timestep=sigma,
                guidance=None,
                encoder_hidden_states=embed,
                txt_ids=Pipe._prepare_text_ids(embed).to("cuda"),
                img_ids=torch.cat([target_ids, source_ids], dim=1),
                return_dict=False,
            )[0][:, : clean.shape[1]]
        loss = torch.nn.functional.mse_loss(predicted.float(), (noise - clean).float())
        self._scaler.scale(loss).backward()
        self._scaler.step(self._optimizer)
        self._scaler.update()
        self._optimizer.zero_grad(set_to_none=True)
        return float(loss.item())

    def peak_gpu_mib(self) -> int:
        mebibytes: int = round(torch.cuda.max_memory_allocated() / 2**20)
        return mebibytes

    def sample(self, pair: Pair, path: Path) -> None:
        assert self._settings is not None
        source = fitted(Image.open(pair.source), self._settings.resolution)
        self._pipe.transformer.eval()
        with torch.no_grad(), torch.autocast("cuda", dtype=DTYPE):
            drawn = self._pipe(
                image=[source],
                width=source.width,
                height=source.height,
                num_inference_steps=SAMPLE_STEPS,
                guidance_scale=SAMPLE_GUIDANCE,
                prompt_embeds=self._captions[pair.caption].to("cuda", DTYPE),
                negative_prompt_embeds=self._negative.to("cuda", DTYPE),
                generator=torch.Generator("cuda").manual_seed(self._settings.seed),
            ).images[0]
        self._pipe.transformer.train()
        path.parent.mkdir(parents=True, exist_ok=True)
        drawn.save(path)

    def _lora_weights(self) -> dict[str, Any]:
        from peft.utils import get_peft_model_state_dict

        weights: dict[str, Any] = get_peft_model_state_dict(self._pipe.transformer)
        return weights

    def save_adapter(self, path: Path) -> None:
        from diffusers import Flux2KleinPipeline
        from diffusers.utils import convert_state_dict_to_diffusers

        weights = {name: tensor.to(DTYPE) for name, tensor in self._lora_weights().items()}
        with tempfile.TemporaryDirectory() as folder:
            Flux2KleinPipeline.save_lora_weights(
                folder, transformer_lora_layers=convert_state_dict_to_diffusers(weights), safe_serialization=True
            )
            shutil.move(Path(folder, "pytorch_lora_weights.safetensors"), path)

    def save_state(self, folder: Path, step: int) -> None:
        from safetensors.torch import save_file

        folder.mkdir(parents=True, exist_ok=True)
        save_file(
            {name: tensor.contiguous() for name, tensor in self._lora_weights().items()}, folder / "lora.safetensors"
        )
        torch.save(
            {"optimizer": self._optimizer.state_dict(), "scaler": self._scaler.state_dict()}, folder / "optimizer.pt"
        )
        (folder / "trainer.json").write_text(json.dumps({"step": step}))

    def load_state(self, folder: Path) -> int:
        from peft.utils import set_peft_model_state_dict
        from safetensors.torch import load_file

        set_peft_model_state_dict(self._pipe.transformer, load_file(folder / "lora.safetensors", device="cuda"))
        kept = torch.load(folder / "optimizer.pt", map_location="cuda")
        self._optimizer.load_state_dict(kept["optimizer"])
        self._scaler.load_state_dict(kept["scaler"])
        step: int = json.loads((folder / "trainer.json").read_text())["step"]
        assert self._settings is not None
        random.seed(self._settings.seed + step)
        return step

    def release(self) -> None:
        self._pipe = self._optimizer = self._scaler = None
        self._examples = []
        free_gpu_memory()


class KleinDrawer:
    def __init__(self, steps: int = 4) -> None:
        self._model = Flux2Klein()
        self._variant = VARIANTS["default"]
        self._steps = steps

    def encode(self, captions: list[str]) -> None:
        self._model.encode(self._variant, captions)

    def draw(self, front: Image.Image, caption: str, seed: int, adapter: Path | None) -> Image.Image:
        self._model.load(self._variant)
        self._model.use_adapter(adapter)
        canvas = Canvas(width=front.width // 16 * 16, height=front.height // 16 * 16, steps=self._steps)
        return self._model.draw(self._variant, canvas, [Drawing(prompt=caption, seed=seed, references=(front,))])[0]

    def release(self) -> None:
        self._model.release()
