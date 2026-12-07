"""Everything the service remembers about one resource.

State is a cache: losing it (a new instance, a wiped bucket) only means the
resource is relearned from the next requests, never wrong answers.
"""

from dataclasses import dataclass, field

import numpy as np
from river import compose
from sklearn.ensemble import IsolationForest

from .features import FEATURES
from .streaming import new_stream

STATE_VERSION = 1
HISTORY_POINTS = 7 * 24 * 12  # a week of 5-minute buckets


@dataclass
class ResourceState:
    resource_type: str
    times: np.ndarray = field(default_factory=lambda: np.empty(0, dtype=np.int64))
    values: np.ndarray = field(default_factory=lambda: np.empty((0, len(FEATURES))))
    forest: IsolationForest | None = None
    # score_samples of the training points, sorted: the latest point is scored
    # by where it falls among them.
    forest_scores: np.ndarray | None = None
    forest_trained_ts: int = 0
    forest_points: int = 0
    stream: compose.Pipeline = field(default_factory=new_stream)
    stream_seen: int = 0
    stream_last_ts: int = -1
    version: int = STATE_VERSION

    def merge(self, times: np.ndarray, values: np.ndarray, limit: int = HISTORY_POINTS) -> None:
        """Add points; a repeated timestamp takes the newer value (buckets fill in)."""
        all_t = np.concatenate([self.times, times])
        all_v = np.concatenate([self.values, values])
        # Last occurrence wins: dedupe on the reversed arrays.
        _, idx = np.unique(all_t[::-1], return_index=True)
        keep = len(all_t) - 1 - idx
        order = np.argsort(all_t[keep], kind="stable")
        self.times = all_t[keep][order][-limit:]
        self.values = all_v[keep][order][-limit:]
