import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from typing import Any, cast
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "klein"))

from PIL import Image

from thurcast_dense import comfy
from thurcast_dense.comfy import Comfy, ComfyFailed, Folders, fetch_source
from thurcast_dense.job import Planned, place_inputs

ORIENTATION = 0x0112
TURNED_A_QUARTER = 6


class Jobs(unittest.TestCase):
    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.folder = Path(temporary.name)

    def test_a_photo_taken_sideways_is_turned_upright(self) -> None:
        photo = self.folder / "picture.jpg"
        exif = Image.Exif()
        exif[ORIENTATION] = TURNED_A_QUARTER
        Image.new("RGB", (200, 100)).save(photo, exif=exif)
        folders = Folders(self.folder / "run")
        folders.prepare()

        cut_out = place_inputs(
            Planned(cast(Any, {}), self.folder, cast(Any, {"model": "trellis-2"}), photo, None), folders
        )

        self.assertFalse(cut_out)
        with Image.open(folders.picture) as placed:
            self.assertEqual(placed.size, (100, 200))

    def test_a_mesh_that_came_out_empty_says_so(self) -> None:
        process = cast(subprocess.Popen[bytes], None)
        with self.assertRaisesRegex(ComfyFailed, "the step save_mesh saved nothing: its mesh is empty"):
            Comfy(process, 0, Folders(self.folder))._saved_file("save_mesh", {"3d": []})

    def test_a_comfyui_that_cannot_be_fetched_gives_the_reason_of_git(self) -> None:
        nowhere = str(self.folder / "nowhere")
        with (
            mock.patch.object(comfy, "COMFYUI_SOURCE", nowhere),
            self.assertRaisesRegex(ComfyFailed, "nowhere"),
        ):
            fetch_source(self.folder / "source")


if __name__ == "__main__":
    unittest.main()
