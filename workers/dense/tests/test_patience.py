import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "klein"))

from thurcast_dense.patience import Patience


class Limits(unittest.TestCase):
    def test_a_piece_may_take_three_times_the_median_of_its_kind_within_bounds(self) -> None:
        patience = Patience()
        self.assertEqual(patience.limit_of("small"), 600)
        for seconds, limit in ((40, 300), (120, 300), (130, 360), (900, 375), (900, 390), (900, 900)):
            patience.took("small", seconds)
            self.assertEqual(patience.limit_of("small"), limit, seconds)
        self.assertEqual(patience.limit_of("large"), 600)

    def test_the_seconds_a_batch_asks_for_are_the_limit_up_to_the_longest(self) -> None:
        patience = Patience()
        self.assertEqual(patience.limit_of("small", asked=60), 60)
        self.assertEqual(patience.limit_of("small", asked=5000), 900)


if __name__ == "__main__":
    unittest.main()
