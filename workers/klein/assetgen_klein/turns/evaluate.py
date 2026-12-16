from pathlib import Path
from typing import Any

from PIL import Image

from .measure import PROFILE_SIDES, is_near_copy, mean, overlap
from .train import Drawer, Pair

ARMS = ("baseline", "candidate")


def evaluate(
    drawer: Drawer,
    held_out: list[Pair],
    evaluation: list[dict[str, Any]],
    root: Path,
    adapter: Path,
    seed: int,
    out: Path,
) -> dict[str, Any]:
    overlaps: dict[str, list[float]] = {arm: [] for arm in ARMS}
    near_copies = dict.fromkeys(ARMS, 0)
    side_overlaps: dict[str, list[float]] = {arm: [] for arm in ARMS}
    views = 0
    drawer.encode(
        [pair.caption for pair in held_out]
        + [item["captions"][side] for item in evaluation for side in PROFILE_SIDES if side in item["captions"]]
    )
    for arm in ARMS:
        weights = adapter if arm == "candidate" else None
        for pair in held_out:
            drawn = drawer.draw(Image.open(pair.source).convert("RGB"), pair.caption, seed, weights)
            drawn.save(saved(out / arm / "held-out" / f"{pair.asset}_{pair.side}.png"))
            overlaps[arm].append(overlap(drawn, Image.open(pair.target)))
        for item in evaluation:
            front = Image.open(root / item["front"]).convert("RGB")
            for side in PROFILE_SIDES:
                if side not in item["captions"]:
                    continue
                drawn = drawer.draw(front, item["captions"][side], seed, weights)
                drawn.save(saved(out / arm / "set" / f"{item['asset']}_{side}.png"))
                near_copies[arm] += is_near_copy(front, drawn)
                side_overlaps[arm].append(overlap(front, drawn))
                views += arm == "baseline"
    return {
        "held_out_silhouette_iou": {arm: mean(overlaps[arm]) for arm in ARMS},
        "near_copy_views": dict(near_copies),
        "side_to_front_iou": {arm: mean(side_overlaps[arm]) for arm in ARMS},
        "set_views": {arm: views for arm in ARMS},
    }


def verdict(evaluation: dict[str, Any]) -> str:
    iou, copies = evaluation["held_out_silhouette_iou"], evaluation["near_copy_views"]
    if copies["baseline"] == 0:
        return "drop: without the adapter no side view was a near copy, so there was nothing for it to fix"
    fewer = copies["candidate"] < copies["baseline"]
    agrees = iou["candidate"] >= iou["baseline"]
    numbers = (
        f"near-copy views {copies['baseline']} -> {copies['candidate']}, "
        f"held-out silhouette IoU {iou['baseline']} -> {iou['candidate']}"
    )
    return f"{'keep' if fewer and agrees else 'drop'}: {numbers}"


def saved(path: Path) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    return path
