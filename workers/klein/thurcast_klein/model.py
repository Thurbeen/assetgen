from collections.abc import Sequence
from dataclasses import dataclass
from typing import Literal, Protocol, TypedDict

from PIL import Image

DEFAULT_MODEL = "klein-base-4b"


@dataclass(frozen=True)
class Variant:
    min_vram_mib: int
    encoder_quant: Literal["int8", "none"]
    quant: Literal["nf4", "none"]
    dtype: Literal["float16", "bfloat16"]
    model: str = DEFAULT_MODEL
    rewrites_prompts: bool = False


VARIANTS: dict[str, Variant] = {
    "default": Variant(min_vram_mib=7500, encoder_quant="int8", quant="nf4", dtype="float16"),
    "full": Variant(min_vram_mib=13312, encoder_quant="none", quant="none", dtype="bfloat16"),
    "large": Variant(min_vram_mib=45000, encoder_quant="none", quant="none", dtype="bfloat16", rewrites_prompts=True),
    "large-as-written": Variant(min_vram_mib=30000, encoder_quant="none", quant="none", dtype="bfloat16"),
}


@dataclass(frozen=True)
class Canvas:
    width: int
    height: int
    steps: int


@dataclass(frozen=True)
class Drawing:
    prompt: str
    seed: int
    references: tuple[Image.Image, ...]


class Loads(TypedDict):
    encoder: int
    denoiser: int


class Model(Protocol):
    @property
    def revision(self) -> str: ...

    def holds(self, model: str) -> bool: ...

    def revision_of(self, model: str) -> str: ...

    def tool_versions(self) -> dict[str, str]: ...

    def loads(self) -> Loads: ...

    def encode(self, variant: Variant, prompts: Sequence[str]) -> None: ...

    def load(self, variant: Variant) -> None: ...

    def draw(self, variant: Variant, canvas: Canvas, drawings: Sequence[Drawing]) -> list[Image.Image]: ...

    def captions(self) -> list[str]: ...

    def peak_vram_mib(self) -> int: ...

    def release(self) -> None: ...
