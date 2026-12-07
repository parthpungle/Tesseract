"""Streaming detection with river's half-space trees.

The forest is retrained every few hours; the stream learns every new point as
it arrives, so it notices a change in behaviour between retrains. Its score
is only trusted once it has seen a couple of windows of data.
"""

import numpy as np
from river import anomaly, compose, preprocessing

from .features import FEATURES, transform

WINDOW = 48  # 4 hours of 5-minute buckets
WARMUP = 2 * WINDOW


def new_stream() -> compose.Pipeline:
    # Half-space trees expect features in [0, 1]: scale online first.
    return preprocessing.MinMaxScaler() | anomaly.HalfSpaceTrees(
        n_trees=15, height=8, window_size=WINDOW, seed=42
    )


def features(values: np.ndarray) -> dict[str, float]:
    return dict(zip(FEATURES, transform(values).tolist(), strict=True))
