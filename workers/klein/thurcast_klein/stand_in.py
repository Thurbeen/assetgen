import hashlib
import re
import time
from collections.abc import Sequence
from importlib import metadata

from PIL import Image, ImageDraw

from .model import Canvas, Drawing, Loads, Variant

BACKGROUND = (220, 220, 220)
FACES_UNTIL_SEED = re.compile(r"\[stand-in faces (left|right) until seed (\d+)\]")
OTHER_WAY = {"left": "right", "right": "left"}
TAKES_MS = re.compile(r"\[stand-in takes (\d+) ms\]")
BREAKS = "[stand-in breaks]"
OUT_OF_MEMORY = "[stand-in out of memory]"
CANNOT_RELEASE = "[stand-in cannot release]"


class StandInBroke(Exception):
    pass


def facing(prompt: str, seed: int) -> str | None:
    told = FACES_UNTIL_SEED.search(prompt)
    if told:
        way = told.group(1)
        return way if seed < int(told.group(2)) else OTHER_WAY[way]
    return next((way for way in ("left", "right") if f"faces the {way} edge" in prompt), None)


def colour_of(drawing: Drawing) -> tuple[int, int, int]:
    digest = hashlib.sha256(f"{drawing.prompt}\n{drawing.seed}".encode())
    for reference in drawing.references:
        digest.update(reference.tobytes())
    red, green, blue = digest.digest()[:3]
    return red // 2, green // 2, blue // 2


class StandIn:
    def __init__(self) -> None:
        self._encoded: set[tuple[Variant, str]] = set()
        self._loaded: Variant | None = None
        self._loads: Loads = {"encoder": 0, "denoiser": 0}
        self._release_fails = False

    @property
    def revision(self) -> str:
        return "stand-in@1"

    def holds(self, model: str) -> bool:
        return True

    def revision_of(self, model: str) -> str:
        return f"{self.revision}/{model}"

    def tool_versions(self) -> dict[str, str]:
        return {"pillow": metadata.version("pillow")}

    def loads(self) -> Loads:
        return {"encoder": self._loads["encoder"], "denoiser": self._loads["denoiser"]}

    def encode(self, variant: Variant, prompts: Sequence[str]) -> None:
        self._release_fails = any(CANNOT_RELEASE in prompt for prompt in prompts)
        missing = {(variant, prompt) for prompt in prompts} - self._encoded
        if missing:
            self._loaded = None
            self._loads["encoder"] += 1
            self._encoded |= missing

    def load(self, variant: Variant) -> None:
        if self._loaded != variant:
            self._loaded = variant
            self._loads["denoiser"] += 1

    def draw(self, variant: Variant, canvas: Canvas, drawings: Sequence[Drawing]) -> list[Image.Image]:
        if self._loaded != variant:
            raise RuntimeError("the stand-in model was asked to draw before it was loaded")
        return [self._picture(variant, canvas, drawing) for drawing in drawings]

    def _picture(self, variant: Variant, canvas: Canvas, drawing: Drawing) -> Image.Image:
        if (variant, drawing.prompt) not in self._encoded:
            raise RuntimeError("the stand-in model was asked to draw a prompt it did not encode")
        if BREAKS in drawing.prompt:
            raise StandInBroke("the prompt asked the stand-in model to break")
        if OUT_OF_MEMORY in drawing.prompt:
            raise RuntimeError("the prompt asked the stand-in model to run out of memory")
        takes = TAKES_MS.search(drawing.prompt)
        if takes:
            time.sleep(int(takes.group(1)) / 1000)
        width, height = canvas.width, canvas.height
        image = Image.new("RGB", (width, height), BACKGROUND)
        pen = ImageDraw.Draw(image)
        colour = colour_of(drawing)
        pen.rectangle((width * 3 // 8, height // 4, width * 5 // 8, height * 3 // 4), fill=colour)
        way = facing(drawing.prompt, drawing.seed)
        if way == "left":
            pen.rectangle((width // 8, height * 3 // 8, width * 3 // 8, height // 2), fill=colour)
        if way == "right":
            pen.rectangle((width * 5 // 8, height * 3 // 8, width * 7 // 8, height // 2), fill=colour)
        return image

    def captions(self) -> list[str]:
        return []

    def peak_vram_mib(self) -> int:
        return 0

    def release(self) -> None:
        self._loaded = None
        if self._release_fails:
            raise RuntimeError("the prompt asked the stand-in model not to release")
