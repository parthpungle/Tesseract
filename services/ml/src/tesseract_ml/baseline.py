"""Seasonal baseline: is the latest point unusual for this time of day?

Most "anomalies" a plain detector raises on cloud metrics are routine: the
nightly batch job, the morning traffic ramp. Comparing the latest value with
the same time of day on earlier days keeps those quiet. The comparison is a
robust z-score (median and MAD), so earlier spikes don't widen the band.

Without two earlier days at this time of day there is no baseline, and the
service says nothing about the resource: with only a few hours of history a
daily ramp and an incident look the same. The pipeline's rule layer covers
the known patterns from the first collection on.
"""

from dataclasses import dataclass

import numpy as np

from .features import NOISE_FLOOR

DAY = 24 * 3600
WINDOW_S = 45 * 60  # compare with points within 45 minutes of this time of day
MIN_DAYS = 2
MAD_TO_SIGMA = 1.4826


@dataclass(frozen=True)
class Baseline:
    median: np.ndarray
    z: np.ndarray
    days: int

    @property
    def max_abs_z(self) -> float:
        return float(np.max(np.abs(self.z)))


def baseline(times: np.ndarray, values: np.ndarray, ts: int, x: np.ndarray) -> Baseline | None:
    """Baseline for value ``x`` at ``ts`` from earlier days; None if too little history."""
    offset = (times - ts) % DAY
    near_time_of_day = np.minimum(offset, DAY - offset) <= WINDOW_S
    # At least most of a day back: the last 45 minutes are not "earlier days".
    ref_mask = near_time_of_day & (times <= ts - DAY + WINDOW_S)
    days = len(np.unique(np.rint((ts - times[ref_mask]) / DAY)))
    if days < MIN_DAYS:
        return None

    ref = values[ref_mask]
    median = np.median(ref, axis=0)
    mad = np.median(np.abs(ref - median), axis=0) * MAD_TO_SIGMA
    scale = np.maximum.reduce([mad, 0.05 * np.abs(median), NOISE_FLOOR])
    return Baseline(median=median, z=(x - median) / scale, days=days)
