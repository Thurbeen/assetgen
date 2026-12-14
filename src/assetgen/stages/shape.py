import importlib
import os
import sys
import types
from pathlib import Path

import numpy as np
import torch

from . import main

TRIPOSG_WEIGHTS = ("VAST-AI/TripoSG", "2c1c516d22d58db486a058d98d31bb6177344e06")
TRIPOSG_CODE = ("https://github.com/VAST-AI-Research/TripoSG.git", "fc5c40990181e2a756c4e0b1c2f4d6b5202faf8c")
HOME = Path(os.environ.get("ASSETGEN_HOME", Path.home() / ".cache" / "assetgen"))


def run(folder: Path, state: dict, params: dict) -> dict:
    load_triposg()
    from huggingface_hub import snapshot_download
    from image_process import prepare_image
    from triposg.pipelines.pipeline_triposg import TripoSGPipeline

    for component in (
        "schedulers.scheduling_rectified_flow",
        "models.autoencoders.autoencoder_kl_triposg",
        "models.transformers.triposg_transformer",
    ):
        importlib.import_module(f"triposg.{component}")

    torch.cuda.reset_peak_memory_stats()
    repo, revision = TRIPOSG_WEIGHTS
    pipe = TripoSGPipeline.from_pretrained(snapshot_download(repo, revision=revision)).to("cuda", torch.float16)
    image = prepare_image(str(folder / "cutout.png"), bg_color=np.array([1.0, 1.0, 1.0]), rmbg_net=None)
    best, tried = None, {}
    for seed in range(params["seed"], params["seed"] + params["candidates"]):
        result = pipe(
            image=image,
            generator=torch.Generator(device="cuda").manual_seed(seed),
            num_inference_steps=params["steps"],
            guidance_scale=params["guidance"],
            flash_octree_depth=params["octree_depth"],
        ).samples[0]
        candidate = mesh_from(result)
        fit = view_fit(preview(candidate, 50000), folder)
        tried[seed] = fit["mean"]
        if best is None or fit["mean"] > best[0]["mean"]:
            best = (fit, seed, candidate)
    fit, chosen, mesh = best
    mesh.export(folder / "raw.glb")
    preview(mesh, params.get("preview_faces", 150000)).export(folder / "raw_preview.glb")
    return {
        "model": f"{repo}@{revision[:8]}",
        "seed": chosen,
        "view_fit": fit,
        "candidates": tried,
        "faces": len(mesh.faces),
        "watertight": bool(mesh.is_watertight),
        "peak_vram_gib": round(torch.cuda.max_memory_allocated() / 2**30, 2),
    }


VIEW_ACROSS = {"front": (1.0, 0.0, 0.0), "back": (-1.0, 0.0, 0.0), "left": (0.0, 0.0, -1.0), "right": (0.0, 0.0, 1.0)}
FIT_SIZE = (192, 256)


def silhouette(mesh, side: str) -> np.ndarray:
    from PIL import Image, ImageDraw

    across = mesh.vertices @ np.array(VIEW_ACROSS[side])
    up = mesh.vertices[:, 1]
    u = (across - across.min()) / np.ptp(across) * (FIT_SIZE[0] - 1)
    v = (up.max() - up) / np.ptp(up) * (FIT_SIZE[1] - 1)
    picture = Image.new("1", FIT_SIZE)
    draw = ImageDraw.Draw(picture)
    for face in mesh.faces:
        draw.polygon([(u[i], v[i]) for i in face], fill=1)
    return np.asarray(picture)


def view_fit(mesh, folder: Path) -> dict:
    from PIL import Image

    fit = {}
    for side in VIEW_ACROSS:
        path = folder / ("cutout.png" if side == "front" else f"cutout_{side}.png")
        if not path.exists():
            continue
        alpha = Image.open(path).getchannel("A").point(lambda a: 255 if a > 128 else 0)
        view = np.asarray(alpha.crop(alpha.getbbox()).resize(FIT_SIZE)) > 0
        shape = silhouette(mesh, side)
        fit[side] = round(max(overlap(shape, view), overlap(shape, view[:, ::-1])), 3)
    fit["mean"] = round(sum(fit.values()) / len(fit), 3)
    return fit


def overlap(a: np.ndarray, b: np.ndarray) -> float:
    return float((a & b).sum() / (a | b).sum())


def preview(mesh, faces: int):
    import pymeshlab
    import trimesh

    meshes = pymeshlab.MeshSet()
    meshes.add_mesh(pymeshlab.Mesh(mesh.vertices, mesh.faces))
    meshes.meshing_decimation_quadric_edge_collapse(targetfacenum=faces, preservenormal=True)
    small = meshes.current_mesh()
    return trimesh.Trimesh(small.vertex_matrix(), small.face_matrix())


def triposg_commit(code: Path) -> str:
    import subprocess

    done = subprocess.run(["git", "-C", str(code), "rev-parse", "HEAD"], capture_output=True, text=True, check=False)
    return done.stdout.strip()


def load_triposg() -> None:
    code = HOME / "TripoSG"
    if triposg_commit(code) != TRIPOSG_CODE[1]:
        raise SystemExit(f"TripoSG code at {code} is missing or not at {TRIPOSG_CODE[1][:8]}: run `assetgen setup`")
    sys.path[:0] = [str(code), str(code / "scripts")]
    sys.modules["diso"] = types.SimpleNamespace(DiffDMC=MarchingCubes)
    restore_removed_diffusers_names()


def restore_removed_diffusers_names() -> None:
    from diffusers.models import normalization

    if not hasattr(normalization, "LayerNorm"):
        normalization.LayerNorm = torch.nn.LayerNorm


def mesh_from(result):
    import trimesh

    if not result:
        raise RuntimeError("TripoSG returned no mesh; its marching-cubes error is printed earlier in shape.log")
    return trimesh.Trimesh(result[0].astype(np.float32), np.ascontiguousarray(result[1]))


def known_box(grid: np.ndarray) -> tuple[slice, ...]:
    known = np.nonzero(np.isfinite(grid))
    if not known[0].size:
        raise ValueError("the SDF grid has no known value")
    return tuple(slice(max(i.min() - 1, 0), i.max() + 2) for i in known)


def filled_from_nearest(grid: np.ndarray, box: tuple[slice, ...], outside: float) -> np.ndarray:
    from scipy import ndimage

    crop = grid[box]
    unknown = ~np.isfinite(crop)
    if not unknown.any() and crop.shape == grid.shape:
        return grid
    filled = np.full(grid.shape, outside, dtype=np.float32)
    nearest = np.empty((3, *crop.shape), dtype=np.int32)
    ndimage.distance_transform_edt(unknown, return_distances=False, return_indices=True, indices=nearest)
    filled[box] = crop[tuple(nearest)]
    return filled


def outside_sign(crop: np.ndarray) -> float:
    rims = [np.take(crop, end, axis=axis) for axis in range(3) for end in (0, -1)]
    known = np.concatenate([rim[np.isfinite(rim)] for rim in rims])
    if not known.size:
        rims = [np.take(crop, end, axis=axis) for axis in range(3) for end in (1, -2)]
        known = np.concatenate([rim[np.isfinite(rim)] for rim in rims])
    return -1.0 if np.median(known) < 0 else 1.0


class MarchingCubes(torch.nn.Module):
    def __init__(self, dtype=torch.float32):
        super().__init__()

    def forward(self, sdf, deform=None, return_quads=False, normalize=False):
        from skimage import measure

        grid = sdf.detach().float().cpu().numpy()
        box = known_box(grid)
        outside = outside_sign(grid[box])
        vertices, faces, _, _ = measure.marching_cubes(filled_from_nearest(grid, box, outside), 0.0, method="lewiner")
        if outside > 0:
            faces = faces[:, ::-1]
        return torch.from_numpy(vertices.copy()), torch.from_numpy(faces.copy())


if __name__ == "__main__":
    main("shape", run)
