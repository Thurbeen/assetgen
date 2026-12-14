import numpy as np
import torch

from assetgen.stages.shape import MarchingCubes


def test_an_enclosed_empty_pocket_adds_no_surface():
    axis = np.linspace(-1, 1, 96)
    x, y, z = np.meshgrid(axis, axis, axis, indexing="ij")
    radius = np.sqrt(x**2 + y**2 + z**2)
    distance = np.maximum(radius - 0.6, 0.3 - radius)
    band = (np.abs(radius - 0.6) < 0.05) | (np.abs(radius - 0.3) < 0.05)
    sdf = np.where(band, distance * 0.3, np.nan).astype(np.float32)

    vertices, _ = MarchingCubes()(torch.from_numpy(sdf))

    found = np.linalg.norm(vertices.numpy() / 95 * 2 - 1, axis=1)
    off_surface = np.minimum(np.abs(found - 0.6), np.abs(found - 0.3))
    assert off_surface.max() < 0.01
