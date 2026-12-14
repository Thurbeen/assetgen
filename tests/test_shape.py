import numpy as np
import pytest
import torch

from assetgen.stages.shape import MarchingCubes


@pytest.mark.parametrize("outside_sign", [1.0, -1.0])
def test_an_enclosed_empty_pocket_adds_no_surface(outside_sign):
    axis = np.linspace(-1, 1, 96)
    x, y, z = np.meshgrid(axis, axis, axis, indexing="ij")
    radius = np.sqrt(x**2 + y**2 + z**2)
    distance = np.maximum(radius - 0.6, 0.3 - radius)
    band = (np.abs(radius - 0.6) < 0.05) | (np.abs(radius - 0.3) < 0.05)
    sdf = np.where(band, outside_sign * distance * 0.3, np.nan).astype(np.float32)

    vertices, _ = MarchingCubes()(torch.from_numpy(sdf))

    found = np.linalg.norm(vertices.numpy() / 95 * 2 - 1, axis=1)
    off_surface = np.minimum(np.abs(found - 0.6), np.abs(found - 0.3))
    assert off_surface.max() < 0.01


@pytest.mark.parametrize("outside_sign", [1.0, -1.0])
def test_a_surface_known_only_in_a_band_makes_one_shell(outside_sign):
    axis = np.linspace(-1, 1, 96)
    x, y, z = np.meshgrid(axis, axis, axis, indexing="ij")
    distance = np.sqrt(x**2 + y**2 + z**2) - 0.6
    sdf = np.where(np.abs(distance) < 0.05, outside_sign * distance * 0.3, np.nan).astype(np.float32)

    vertices, _ = MarchingCubes()(torch.from_numpy(sdf))

    radius = np.linalg.norm(vertices.numpy() / 95 * 2 - 1, axis=1)
    assert np.abs(radius - 0.6).max() < 0.01


@pytest.mark.parametrize("outside_sign", [1.0, -1.0])
def test_the_extracted_surface_faces_outward_after_triposg_flips_it(outside_sign):
    import trimesh

    axis = np.linspace(-1, 1, 64)
    x, y, z = np.meshgrid(axis, axis, axis, indexing="ij")
    sdf = (outside_sign * (np.sqrt(x**2 + y**2 + z**2) - 0.6)).astype(np.float32)

    vertices, faces = MarchingCubes()(torch.from_numpy(sdf))

    flipped_by_triposg = faces.numpy()[:, ::-1]
    assert trimesh.Trimesh(vertices.numpy(), flipped_by_triposg).volume > 0


def test_a_field_with_no_known_value_says_so():
    from assetgen.stages.shape import mesh_from

    with pytest.raises(RuntimeError, match="no mesh"):
        mesh_from(None)


@pytest.mark.parametrize("outside_sign", [1.0, -1.0])
def test_a_surface_known_only_in_a_band_faces_outward_after_triposg_flips_it(outside_sign):
    import trimesh

    axis = np.linspace(-1, 1, 96)
    x, y, z = np.meshgrid(axis, axis, axis, indexing="ij")
    distance = np.sqrt(x**2 + y**2 + z**2) - 0.6
    sdf = np.where(np.abs(distance) < 0.05, outside_sign * distance * 0.3, np.nan).astype(np.float32)

    vertices, faces = MarchingCubes()(torch.from_numpy(sdf))

    assert trimesh.Trimesh(vertices.numpy(), faces.numpy()[:, ::-1]).volume > 0


def test_the_candidate_whose_silhouettes_match_the_views_wins(tmp_path):
    import trimesh
    from PIL import Image

    from assetgen.stages.shape import silhouette, view_fit

    clean = trimesh.creation.box(extents=[0.6, 1.8, 0.4])
    lump = trimesh.creation.box(extents=[0.15, 0.6, 0.2])
    lump.apply_translation([0, 0.3, -0.28])
    braided = trimesh.util.concatenate([clean, lump])
    for side, name in (("front", "cutout.png"), ("back", "cutout_back.png"), ("left", "cutout_left.png")):
        alpha = Image.fromarray(silhouette(clean, side).astype(np.uint8) * 255)
        picture = Image.new("RGBA", alpha.size, (200, 50, 50, 0))
        picture.putalpha(alpha)
        picture.save(tmp_path / name)

    assert view_fit(clean, tmp_path)["mean"] > view_fit(braided, tmp_path)["mean"] + 0.05
