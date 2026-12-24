from dataclasses import dataclass
from typing import Literal

type ModelName = Literal["trellis-2", "direct3d-v3"]

COMFYUI_SOURCE = "https://github.com/comfyanonymous/ComfyUI"
COMFYUI_VERSION = "0.50.0"
COMFYUI_COMMIT = "908b255d84823bcd8449ce149bdd1ef3706a6490"

MIT = "MIT"
DINOV3 = "DINOv3 License"


@dataclass(frozen=True)
class Repository:
    name: str
    revision: str


@dataclass(frozen=True)
class ModelFile:
    repository: Repository
    path: str
    sha256: str
    licence: str = MIT

    @property
    def name(self) -> str:
        return self.path.rpartition("/")[2]


TRELLIS = Repository("Comfy-Org/TRELLIS.2", "430a9d09b2416687018c8fe8edced2ad4858a439")
DIRECT3D = Repository("Comfy-Org/Direct3D-v3", "d6b7eb5bc6ca5909b14d58597931144b80558d91")
MOGE = Repository("Comfy-Org/MoGe", "1484985258ba7ef45c314144fcf0e90924ffbf44")
BIREFNET = Repository("Comfy-Org/BiRefNet", "884af709e9b795d89dafbf97f29c8d6a2386f5c6")

TRELLIS_DIFFUSION = ModelFile(
    TRELLIS,
    "diffusion_models/trellis_2_bf16.safetensors",
    "bf8ebe29f2d73722ca8a17b7aa65ef07650eb26d04799ae600482058f96921b5",
)
TRELLIS_SHAPE_VAE = ModelFile(
    TRELLIS,
    "vae/trellis_2_shape_vae_bf16.safetensors",
    "de0cb4949a76c59ee5c091a995a69bcc8c51d5aeda939f0c641a50d2a72341f4",
)
TRELLIS_TEXTURE_VAE = ModelFile(
    TRELLIS,
    "vae/trellis_2_texture_vae_bf16.safetensors",
    "714e5ebf094a610e12a8e3b5175c18a62f37f6ea4218acb6073644456b73ab0e",
)
DINO_LARGE = ModelFile(
    TRELLIS,
    "clip_vision/dino_v3_vit_l.safetensors",
    "5cb785e458de7c460579082418af81f5c62380c181599344bdc60898c63468ee",
    DINOV3,
)
DINO_HUGE = ModelFile(
    DIRECT3D,
    "clip_vision/dino_v3_vit_h_bf16.safetensors",
    "a29ef35101a16966972a0d50732a6f3a608ff7cfffb2afa9bbe9007cb842cc53",
    DINOV3,
)
MOGE_2 = ModelFile(
    MOGE,
    "geometry_estimation/moge_2_vitl_normal_fp16.safetensors",
    "cb1a692d03235671e959e81360d7b4d9f44aefadb1f852d6ca6aa17799d5e31f",
)
BIREFNET_MATTE = ModelFile(
    BIREFNET,
    "background_removal/birefnet.safetensors",
    "9ab37426bf4de0567af6b5d21b16151357149139362e6e8992021b8ce356a154",
)
DIRECT3D_DIFFUSION = {
    512: ModelFile(
        DIRECT3D,
        "diffusion_models/direct3d_v3_1.1_512_bf16.safetensors",
        "3a68b77e940f4a682e91f7ae588cfd82e51d9fcd9311c81bac0a5dffe4f185d4",
    ),
    1024: ModelFile(
        DIRECT3D,
        "diffusion_models/direct3d_v3_1.1_1024_bf16.safetensors",
        "be7c985be1f7634f482ed81cc832bc8cba8efd734e5c450b5804cbfe835c142f",
    ),
    1536: ModelFile(
        DIRECT3D,
        "diffusion_models/direct3d_v3_1.1_1536_bf16.safetensors",
        "5219c9d9f03b9212246c7683da1ea77cb679d340fc9f152329c42b698baae094",
    ),
}

REPOSITORY_OF: dict[ModelName, Repository] = {"trellis-2": TRELLIS, "direct3d-v3": DIRECT3D}


def files_of(model: ModelName, resolution: int) -> list[ModelFile]:
    if model == "trellis-2":
        return [BIREFNET_MATTE, DINO_LARGE, TRELLIS_DIFFUSION, TRELLIS_SHAPE_VAE, TRELLIS_TEXTURE_VAE]
    cascade = [file for grid, file in DIRECT3D_DIFFUSION.items() if grid <= resolution]
    return [BIREFNET_MATTE, MOGE_2, DINO_HUGE, *cascade]
