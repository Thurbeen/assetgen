from collections.abc import Sequence

import numpy as np
from numpy.typing import NDArray
from PIL import Image

SILHOUETTE_SIZE = (96, 128)
BACKGROUND_DISTANCE = 24
NEAR_COPY_IOU = 0.8
PROFILE_SIDES = ("left", "right")

Mask = NDArray[np.bool_]


def silhouette(image: Image.Image) -> Mask:
    grey = np.asarray(image.convert("L").resize(SILHOUETTE_SIZE, Image.Resampling.BICUBIC), dtype=np.int16)
    border = np.concatenate([grey[0], grey[-1], grey[:, 0], grey[:, -1]])
    mask: Mask = np.abs(grey - int(np.median(border))) > BACKGROUND_DISTANCE
    return mask


def overlap(first: Image.Image, second: Image.Image) -> float:
    a, b = silhouette(first), silhouette(second)
    union = int(np.logical_or(a, b).sum())
    return 1.0 if union == 0 else int(np.logical_and(a, b).sum()) / union


def is_near_copy(front: Image.Image, view: Image.Image, limit: float = NEAR_COPY_IOU) -> bool:
    return overlap(front, view) >= limit


def mean(values: Sequence[float]) -> float:
    return round(sum(values) / len(values), 4) if values else 0.0
