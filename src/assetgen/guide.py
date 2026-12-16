import json
from pathlib import Path
from typing import Literal

import numpy as np
import trimesh
from PIL import Image, ImageDraw

from . import asset
from .errors import AssetError
from .stages import views

Proxy = Literal["mesh", "slab"]
X, Y, Z = np.eye(3)
CAMERAS = {
    "back": (-X, Y, -Z),
    "left": (-Z, Y, X),
    "right": (Z, Y, -X),
    "top": (X, -Z, Y),
}
MARGIN = 0.1
SLAB_HEIGHT = 0.15
BACKGROUND = (255, 255, 255)
AMBIENT, DIFFUSE = 0.3, 0.55


def run(folder: Path, proxy: Proxy = "mesh") -> dict[str, str]:
    state = asset.load(folder)
    params = json.loads(json.dumps(state["params"]))
    wanted = list(views.prompts_for(state, params["views"]))
    mesh = proxy_mesh(folder, proxy)
    size = concept_size(folder)
    scale = common_scale(mesh, wanted, size)
    written = {}
    for side in wanted:
        name = f"shape_{side}.png"
        draw(mesh, side, size, scale).save(folder / name)
        params["views"][f"{side}_shape"] = name
        written[side] = name
    asset.replace_params(folder, params)
    return written


def concept_size(folder: Path) -> tuple[int, int]:
    concept = folder / "concept.png"
    if not concept.exists():
        raise AssetError(f"no concept.png in {folder}: run the concept stage first")
    with Image.open(concept) as image:
        return image.size


def proxy_mesh(folder: Path, proxy: Proxy) -> trimesh.Trimesh:
    if proxy == "slab":
        return trimesh.creation.box(extents=(1.0, SLAB_HEIGHT, 1.0))
    raw = folder / "raw.glb"
    if not raw.exists():
        raise AssetError(f"no raw.glb in {folder}: run the cutout and shape stages first, or use the slab proxy")
    mesh = trimesh.load(raw, force="mesh")
    if not isinstance(mesh, trimesh.Trimesh):
        raise AssetError(f"{raw} holds no triangle mesh")
    mesh.apply_translation(-mesh.bounds.mean(axis=0))
    return mesh


def projected(mesh: trimesh.Trimesh, side: str) -> np.ndarray:
    across, up, _ = CAMERAS[side]
    return np.stack([mesh.vertices @ across, mesh.vertices @ up], axis=1)


def common_scale(mesh: trimesh.Trimesh, sides: list[str], size: tuple[int, int]) -> float:
    room = np.array(size) * (1 - 2 * MARGIN)
    spans = [np.ptp(projected(mesh, side), axis=0) for side in sides]
    return float(min(np.min(room / np.maximum(span, 1e-9)) for span in spans))


def draw(mesh: trimesh.Trimesh, side: str, size: tuple[int, int], scale: float) -> Image.Image:
    _, _, toward = CAMERAS[side]
    flat = projected(mesh, side) * scale
    points = np.stack([size[0] / 2 + flat[:, 0], size[1] / 2 - flat[:, 1]], axis=1)
    depth = (mesh.vertices @ toward)[mesh.faces].mean(axis=1)
    light = mesh.face_normals @ toward
    picture = Image.new("RGB", size, BACKGROUND)
    pen = ImageDraw.Draw(picture)
    for face in np.argsort(depth):
        shade = round(255 * (AMBIENT + DIFFUSE * abs(light[face])))
        pen.polygon([tuple(point) for point in points[mesh.faces[face]]], fill=(shade, shade, shade))
    return picture
