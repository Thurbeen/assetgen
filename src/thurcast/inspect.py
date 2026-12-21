from pathlib import Path

import numpy as np
import trimesh


def colour_by_height(glb: Path) -> dict:
    mesh = next(iter(trimesh.load_scene(glb).geometry.values()))
    colours = mesh.visual.to_color().vertex_colors[:, :3].astype(float)
    height = mesh.vertices[:, 1]
    low, high = np.quantile(height, [0.25, 0.75])
    return {
        "top": colours[height > high].mean(axis=0).round().tolist(),
        "bottom": colours[height < low].mean(axis=0).round().tolist(),
    }


def colour_by_facing(glb: Path) -> dict:
    mesh = next(iter(trimesh.load_scene(glb).geometry.values()))
    colours = mesh.visual.to_color().vertex_colors[:, :3].astype(float)
    facing = mesh.vertex_normals[:, 2]
    return {
        "front": colours[facing > 0.7].mean(axis=0).round().tolist(),
        "back": colours[facing < -0.7].mean(axis=0).round().tolist(),
    }
