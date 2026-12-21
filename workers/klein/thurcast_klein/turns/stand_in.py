import json
from pathlib import Path

from PIL import Image, ImageOps

from .train import Pair, Settings


class StandInTrainer:
    revision = "stand-in"

    def __init__(self) -> None:
        self._pairs: list[Pair] = []
        self._step = 0

    def tools(self) -> dict[str, str]:
        return {"stand-in": "1"}

    def prepare(self, pairs: list[Pair], shown: Pair, settings: Settings) -> None:
        self._pairs = pairs

    def step(self, index: int) -> float:
        self._step = index + 1
        return 1 / (1 + index / 10)

    def peak_gpu_mib(self) -> int:
        return 0

    def sample(self, pair: Pair, path: Path) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        Image.open(pair.target).save(path)

    def save_adapter(self, folder: Path) -> Path:
        path = folder / "adapter.json"
        path.write_bytes(json.dumps({"stand-in": [pair.target.name for pair in self._pairs]}).encode())
        return path

    def save_state(self, folder: Path, step: int) -> None:
        folder.mkdir(parents=True, exist_ok=True)
        (folder / "stand-in.json").write_text(json.dumps({"step": step}))

    def load_state(self, folder: Path) -> int:
        step: int = json.loads((folder / "stand-in.json").read_text())["step"]
        return step

    def release(self) -> None:
        self._pairs = []


class StandInDrawer:
    def encode(self, captions: list[str]) -> None:
        return None

    def draw(self, front: Image.Image, caption: str, seed: int, adapter: Path | None) -> Image.Image:
        if adapter is None:
            return front.copy()
        turned = front.resize((max(1, front.width // 3), front.height))
        background = front.convert("L").getpixel((0, 0))
        shade = int(background) if isinstance(background, (int, float)) else 0
        return ImageOps.pad(turned, front.size, color=(shade, shade, shade))

    def release(self) -> None:
        return None
