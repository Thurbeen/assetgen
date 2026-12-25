import tempfile
import unittest
from pathlib import Path

from check_comfyui import every_workflow
from thurcast_dense.glb import triangles_of
from thurcast_dense.graph import Asked, workflow_of
from thurcast_dense.interface import problems_of, read_snapshot
from thurcast_dense.pins import DIRECT3D, MOGE, files_of
from thurcast_dense.stand_in import glb

ASKED = Asked("trellis-2", 1, 1536, 200_000, True)


class Workflows(unittest.TestCase):
    def test_every_workflow_fits_the_nodes_of_the_pinned_comfyui(self) -> None:
        nodes = read_snapshot()
        for asked, flow in every_workflow():
            with self.subTest(asked):
                self.assertEqual(problems_of(flow.graph, nodes), [])

    def test_a_workflow_that_does_not_fit_is_refused_with_the_reason(self) -> None:
        nodes = read_snapshot()
        for node, name, value, says in [
            ("structure", "sampler_name", "no-such-sampler", "is not one of"),
            ("remesh", "sign_mode.fill", "much", "is not FLOAT"),
            ("remesh", "no_such_input", 1, "has no input"),
            ("bake_colour", "texture_size", 16384, "is not from"),
            ("bake_colour", "mesh", ["encoder", 0], "gives CLIP_VISION, not MESH"),
            ("save_mesh", "mesh", ["nowhere", 0], "no node is named nowhere"),
        ]:
            with self.subTest(f"{node}.{name}"):
                graph = workflow_of(ASKED).graph
                graph[node]["inputs"][name] = value
                problems = problems_of(graph, nodes)
                self.assertEqual(len(problems), 1, problems)
                self.assertIn(says, problems[0])
        graph = workflow_of(ASKED).graph
        del graph["structure"]["inputs"]["seed"]
        self.assertEqual(problems_of(graph, nodes), ["structure: seed is missing"])

    def test_a_lower_resolution_leaves_out_the_last_refiner_and_downloads_no_file_for_it(self) -> None:
        for resolution, stages in [(1024, 2), (1536, 3)]:
            flow = workflow_of(Asked("direct3d-v3", 1, resolution, 200_000, True))
            refiners = [node for node in flow.graph.values() if node["class_type"] == "UNETLoader"]
            files = [file for file in files_of("direct3d-v3", resolution) if file.path.startswith("diffusion_models/")]
            self.assertEqual((len(refiners), len(files)), (stages, stages))

    def test_trellis_2_alone_downloads_no_file_only_direct3d_v3_reads(self) -> None:
        for resolution in (1024, 1536):
            refiner_only = {DIRECT3D, MOGE}
            self.assertEqual(
                [file for file in files_of("trellis-2", resolution) if file.repository in refiner_only], []
            )

    def test_the_triangles_of_a_mesh_are_read_from_its_file(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "mesh.glb"
            path.write_bytes(glb(123))
            self.assertEqual(triangles_of(path), 123)


if __name__ == "__main__":
    unittest.main()
