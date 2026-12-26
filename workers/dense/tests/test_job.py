import os
import subprocess
import sys
import tempfile
import time
import unittest
from collections.abc import Generator
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "klein"))

from PIL import Image
from thurcast_klein.contract.job_result import GpuSample
from thurcast_klein.contract_check import Contract
from thurcast_klein.gpu import no_gpu, nvidia_smi
from thurcast_klein.server import SCHEMAS, Worker

from thurcast_dense import comfy
from thurcast_dense.activity import LOG_TAIL_BYTES, Activity
from thurcast_dense.comfy import Comfy, ComfyFailed, Folders, OutOfMemory, fetch_source, started
from thurcast_dense.graph import Asked, workflow_of
from thurcast_dense.job import Machine, Planned, place_inputs
from thurcast_dense.patience import Patience
from thurcast_dense.room import Stay
from thurcast_dense.server import DenseWorker
from thurcast_dense.stand_in import stand_in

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

    def test_a_job_waits_until_comfyui_listens_before_it_is_posted(self) -> None:
        registers_after_seconds = 0.5
        late = stand_in(["--listens-after", str(registers_after_seconds)])
        with started(late, Folders(self.folder)) as running, ThreadPoolExecutor() as pool:
            asked = Asked("trellis-2", 1, 1024, 10, True)
            ran = pool.submit(running.run, workflow_of(asked), Activity("job", self.folder / "comfyui.log"), 10)
            self.assertIn("mesh.glb", ran.result(timeout=10).files)

    def test_a_comfyui_that_is_killed_while_it_starts_counts_as_out_of_memory(self) -> None:
        def killed(folders: Folders, port: int) -> list[str]:
            return ["sh", "-c", "kill -KILL $$"]

        with self.assertRaisesRegex(OutOfMemory, "SIGKILL"), started(killed, Folders(self.folder)):
            pass

    def test_a_short_piece_inside_a_long_one_takes_none_of_its_seconds(self) -> None:
        machine = Machine(lambda: stand_in([]), lambda files: None, self.folder)
        worker = DenseWorker(machine, self.folder, Contract(SCHEMAS), no_gpu, 1, Patience())
        sample: GpuSample = {"seconds": 5, "util": 0, "memory_mib": 0, "phase": "compute"}
        now = time.monotonic()
        worker._began = {"long": now - 5, "short": now - 1}

        self.assertEqual(worker._not_yet_counted("short", [sample]), [])
        del worker._began["short"]
        self.assertEqual(worker._not_yet_counted("long", [sample]), [sample])
        del worker._began["long"]
        worker._began["late"] = now - 3
        self.assertLess(sum(each["seconds"] for each in worker._not_yet_counted("late", [sample])), 1)

    def test_a_piece_made_again_loses_the_time_it_ran_but_not_the_time_it_first_waited(self) -> None:
        clock = SimpleNamespace(now=0.0)
        waits = iter([240, 100])
        limits: list[float] = []

        @contextmanager
        def held(key: str, kind: str, alone: bool = False) -> Generator[Stay]:
            clock.now += next(waits)
            yield Stay(key, kind, must_be_alone=alone)

        def run(*asked: Any) -> Any:
            limits.append(asked[-1])
            if len(limits) == 1:
                clock.now += 400
                raise OutOfMemory("full")
            return {"job_key": "0" * 64, "status": "failed", "error": "stop here"}

        machine = Machine(lambda: stand_in([]), lambda files: None, self.folder)
        worker = DenseWorker(machine, self.folder, Contract(SCHEMAS), no_gpu, 1, Patience(first=900))
        with (
            mock.patch.object(worker._room, "held", held),
            mock.patch("thurcast_dense.server.run_job", run),
            mock.patch("thurcast_dense.server.time", SimpleNamespace(monotonic=lambda: clock.now)),
        ):
            worker.draw([cast(Any, {"job_key": "0" * 64, "params": {}})])

        self.assertEqual(limits, [900, 1100 - 400 - 100])

    def test_a_job_that_breaks_the_worker_leaves_no_start_time_for_the_next_try(self) -> None:
        machine = Machine(lambda: stand_in([]), lambda files: None, self.folder)
        worker = DenseWorker(machine, self.folder, Contract(SCHEMAS), no_gpu, 1, Patience())
        with (
            mock.patch("thurcast_dense.server.run_job", side_effect=RuntimeError("unexpected")),
            self.assertRaisesRegex(RuntimeError, "unexpected"),
        ):
            worker.draw([cast(Any, {"job_key": "0" * 64, "params": {}})])

        self.assertEqual(worker._first_began, {})

    def test_two_comfyuis_never_get_the_same_port(self) -> None:
        ports = [comfy.free_port() for _ in range(200)]
        self.assertEqual(len(set(ports)), len(ports))

    def test_a_long_log_is_told_from_the_start_of_a_line(self) -> None:
        log = self.folder / "comfyui.log"
        log.write_text("cut in the middle\n" + "x" * (LOG_TAIL_BYTES - 8) + "\n")
        self.assertEqual(Activity("job", log).told()["log"], "x" * (LOG_TAIL_BYTES - 8) + "\n")

        redraws = "".join(f"\r{at:05} of a long download" for at in range(1000))
        log.write_text(f"got prompt\n{redraws}")
        told = Activity("job", log).told()["log"]
        self.assertRegex(told, r"\A\d{5} of a long download\r")
        self.assertTrue(told.endswith("00999 of a long download"))

        log.write_text("whole\n")
        self.assertEqual(Activity("job", log).told()["log"], "whole\n")

    def test_a_result_names_the_card_of_a_worker_that_uses_one(self) -> None:
        def device_of(cards: str, probe: Any) -> Any:
            smi = self.folder / "nvidia-smi"
            smi.write_text(f"#!/bin/sh\nprintf '{cards}'\n")
            smi.chmod(0o755)
            with mock.patch.dict(os.environ, {"PATH": f"{self.folder}:{os.environ['PATH']}"}):
                worker = Worker(self.folder, Contract(SCHEMAS), probe, 1)
            job = cast(Any, {"job_key": "0" * 64})
            worker._latest[job["job_key"]] = job
            result = {"version": 2, "job_key": job["job_key"], "status": "ok", "outputs": {}, "metrics": {}}
            worker.keep(job, cast(Any, {**result, "model_revision": None, "tool_versions": {}}))
            kept = cast(Any, worker._results[job["job_key"]])
            self.assertEqual(kept["status"], "ok")
            return kept.get("device")

        a40 = {"name": "NVIDIA A40", "memory_mib": 46068}
        self.assertEqual(device_of("46068, NVIDIA A40\\n", nvidia_smi), a40)
        self.assertEqual(device_of("46068, NVIDIA A40\\n46068, NVIDIA A40\\n", nvidia_smi), a40)
        self.assertIsNone(device_of("46068, NVIDIA A40\\n8192, NVIDIA T1000\\n", nvidia_smi))
        self.assertIsNone(device_of("46068, NVIDIA A40\\n", no_gpu))

    def test_a_report_that_breaks_the_contract_still_says_why_the_job_failed(self) -> None:
        worker = Worker(self.folder, Contract(SCHEMAS), no_gpu, 1)
        job = cast(Any, {"job_key": "0" * 64})
        worker._latest[job["job_key"]] = job
        broken = {"job_key": job["job_key"], "status": "failed", "error": "ComfyUI ended", "overdue": True}
        worker.keep(job, cast(Any, broken))
        kept = cast(Any, worker._results[job["job_key"]])
        self.assertRegex(kept["error"], r"^ComfyUI ended \(the worker built a result that breaks .*\)$")
        self.assertTrue(kept.get("overdue"))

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
