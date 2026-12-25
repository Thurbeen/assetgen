import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "klein"))

from thurcast_klein.contract.job_result import GpuSample
from thurcast_klein.contract_check import Contract
from thurcast_klein.server import SCHEMAS

from thurcast_dense.room import LONGEST_ALONE_TO_SHARE_SECONDS, Memory, Room, last_seconds, ram_of_the_container

WHOLE = Memory(100, 100)
SMALL = "small"


class Rooms(unittest.TestCase):
    def room_that_saw(self, peaks: dict[str, Memory], whole: Memory | None = WHOLE) -> Room:
        room = Room(whole)
        for kind, peak in peaks.items():
            with room.held(f"first {kind}", kind) as stay:
                room.saw(peak)
                stay.is_complete = True
        return room

    def fits_beside(self, room: Room, inside: str, kind: str, key: str = "next", alone: bool = False) -> bool:
        entered = threading.Event()

        def enter() -> None:
            with room.held(key, kind, alone):
                entered.set()

        waits = threading.Thread(target=enter)
        with room.held("inside", inside):
            waits.start()
            fits = entered.wait(0.2)
        waits.join(5)
        self.assertTrue(entered.is_set())
        return fits

    def test_two_share_only_when_card_and_ram_hold_both_peaks_with_some_to_spare(self) -> None:
        for peak, fits in ((Memory(41, 41), True), (Memory(42, 10), False), (Memory(10, 42), False)):
            self.assertEqual(self.fits_beside(self.room_that_saw({SMALL: peak}), SMALL, SMALL), fits, peak)
        self.assertFalse(self.fits_beside(self.room_that_saw({SMALL: Memory(1, 1)}, None), SMALL, SMALL))

    def test_each_kind_is_measured_alone_before_it_shares(self) -> None:
        room = self.room_that_saw({SMALL: Memory(20, 20)})
        self.assertFalse(self.fits_beside(room, SMALL, "large"))
        both = self.room_that_saw({SMALL: Memory(20, 20), "large": Memory(60, 60)})
        self.assertTrue(self.fits_beside(both, SMALL, "large"))
        self.assertFalse(self.fits_beside(both, "large", "large"))

    def test_a_failed_piece_says_nothing_about_what_a_piece_needs(self) -> None:
        room = Room(WHOLE)
        with room.held("failed", SMALL):
            room.saw(Memory(1, 1))
        self.assertFalse(self.fits_beside(room, SMALL, SMALL))

    def test_a_job_posted_twice_never_runs_beside_itself(self) -> None:
        room = self.room_that_saw({SMALL: Memory(20, 20)})
        self.assertFalse(self.fits_beside(room, SMALL, SMALL, key="inside"))

    def test_none_shares_after_a_piece_had_to_be_alone(self) -> None:
        room = self.room_that_saw({SMALL: Memory(20, 20)})
        self.assertFalse(self.fits_beside(room, SMALL, SMALL, alone=True))
        self.assertFalse(self.fits_beside(room, SMALL, SMALL))

    def test_ram_in_use_leaves_out_what_the_kernel_can_take_back(self) -> None:
        mib = 1 << 20
        for folder, limit, used, prefix in (
            (".", "memory.max", "memory.current", ""),
            ("memory", "memory.limit_in_bytes", "memory.usage_in_bytes", "total_"),
        ):
            with tempfile.TemporaryDirectory() as temporary:
                cgroups = Path(temporary)
                (cgroups / folder).mkdir(exist_ok=True)
                (cgroups / folder / used).write_text(f"{30 * mib}\n")
                (cgroups / folder / "memory.stat").write_text(
                    f"{prefix}active_file {4 * mib}\n{prefix}inactive_file {6 * mib}\n"
                )
                self.assertIsNone(ram_of_the_container(cgroups))
                (cgroups / folder / limit).write_text(f"{40 * mib}\n")
                ram = ram_of_the_container(cgroups)
                assert ram is not None
                self.assertEqual((ram.whole_mib, ram.in_use_mib()), (40, 20))
                for unlimited in ("max", "9223372036854771712"):
                    (cgroups / folder / limit).write_text(f"{unlimited}\n")
                    self.assertIsNone(ram_of_the_container(cgroups))

    def test_a_piece_whose_card_was_never_read_does_not_share(self) -> None:
        self.assertFalse(self.fits_beside(self.room_that_saw({SMALL: Memory(0, 20)}), SMALL, SMALL))

    def test_a_piece_too_long_to_be_made_again_within_its_time_limit_does_not_share(self) -> None:
        room = Room(WHOLE)
        for seconds, fits in ((LONGEST_ALONE_TO_SHARE_SECONDS, True), (LONGEST_ALONE_TO_SHARE_SECONDS + 1, False)):
            with room.held("first", SMALL) as stay:
                room.saw(Memory(20, 20))
                stay.seconds = seconds
                stay.is_complete = True
            self.assertEqual(self.fits_beside(room, SMALL, SMALL), fits, seconds)

    def test_a_long_piece_or_one_slowed_by_another_stops_no_other_kind_from_sharing(self) -> None:
        room = self.room_that_saw({SMALL: Memory(20, 20)})
        with room.held("long", "large") as stay:
            room.saw(Memory(20, 20))
            stay.seconds = LONGEST_ALONE_TO_SHARE_SECONDS + 1
            stay.is_complete = True
        self.assertFalse(self.fits_beside(room, SMALL, "large"))
        self.assertTrue(self.fits_beside(room, SMALL, SMALL))
        with room.held("one", SMALL), room.held("two", SMALL) as slowed:
            slowed.seconds = LONGEST_ALONE_TO_SHARE_SECONDS + 1
            slowed.is_complete = True
        self.assertTrue(self.fits_beside(room, SMALL, SMALL))

    def test_pieces_made_again_alone_keep_their_order(self) -> None:
        room = Room(WHOLE)
        order: list[str] = []

        def enter(key: str) -> None:
            with room.held(key, SMALL, alone=True):
                order.append(key)

        again = [threading.Thread(target=enter, args=(key,)) for key in ("one", "two", "three")]
        with room.held("inside", SMALL):
            for waiting, thread in enumerate(again, start=1):
                thread.start()
                while len(room._line) < waiting:
                    time.sleep(0.001)
        for thread in again:
            thread.join(5)
        self.assertEqual(order, ["one", "two", "three"])

    def test_only_the_last_seconds_of_samples_are_counted(self) -> None:
        def sample(seconds: float) -> GpuSample:
            return {"seconds": seconds, "util": 50, "memory_mib": 1, "phase": "compute"}

        samples = [sample(1), sample(2), sample(3)]
        self.assertEqual(last_seconds(samples, 4), [sample(1), sample(3)])
        self.assertEqual(last_seconds(samples, 9), samples)
        self.assertEqual(last_seconds(samples, 0), [])

    def test_a_sample_too_short_to_count_does_not_spoil_the_result_of_a_job(self) -> None:
        sample: GpuSample = {"seconds": 0.05, "util": 0, "memory_mib": 0, "phase": "load"}
        result = {
            "version": 2,
            "job_key": "0" * 64,
            "status": "failed",
            "outputs": {},
            "metrics": {},
            "model_revision": None,
            "tool_versions": {},
            "error": "ComfyUI ended during the job",
        }
        for seconds in (0.0004, 0.0504):
            samples = last_seconds([sample, sample], seconds)
            self.assertEqual(Contract(SCHEMAS).problems("job-result", {**result, "gpu_samples": samples}), [])
