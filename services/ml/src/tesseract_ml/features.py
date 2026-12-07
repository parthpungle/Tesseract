"""The metric features every detector sees, in a fixed order."""

import numpy as np

from .schemas import MetricPoint

FEATURES: tuple[str, ...] = (
    "cpu_utilization",
    "invocation_count",
    "network_in",
    "network_out",
    "estimated_hourly_cost",
)

LABELS = {
    "cpu_utilization": "CPU",
    "invocation_count": "invocations",
    "network_in": "network in",
    "network_out": "network out",
    "estimated_hourly_cost": "hourly cost",
}

# Smallest spread treated as meaningful, per feature, so a perfectly flat
# history doesn't turn a tiny wobble into a huge z-score. Units: percent,
# invocations per bucket, bytes, dollars per hour.
NOISE_FLOOR = np.array([1.0, 1.0, 1024.0, 1024.0, 0.001])


def row(p: MetricPoint) -> list[float]:
    return [float(getattr(p, f)) for f in FEATURES]


def as_dict(values: np.ndarray) -> dict[str, float]:
    return {f: round(float(v), 6) for f, v in zip(FEATURES, values, strict=True)}


def transform(values: np.ndarray) -> np.ndarray:
    """What the forest is trained on: log scale tames bytes and spiky counts."""
    return np.log1p(np.maximum(values, 0.0))
