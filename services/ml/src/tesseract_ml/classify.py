"""Name what kind of anomaly a flagged point is, and say why.

Ported from the Flask service's ``_classify_anomaly``, comparing against the
baseline median rather than the batch mean, so one spike in the window
doesn't hide the next.
"""

import numpy as np

from .baseline import Baseline
from .features import FEATURES, LABELS
from .schemas import AnomalyType

CPU, INVOCATIONS, NET_IN, NET_OUT, COST = range(len(FEATURES))


def classify(resource_type: str, x: np.ndarray, b: Baseline, gate: float) -> AnomalyType:
    rt = resource_type.lower()
    m, z = b.median, b.z
    if rt == "compute" and x[CPU] < 5 and z[CPU] <= -gate:
        return "idle_instance"
    if (
        rt == "cloud_function"
        and x[INVOCATIONS] > 5 * max(m[INVOCATIONS], 1)
        and z[INVOCATIONS] >= gate
    ):
        return "runaway_function"
    if rt == "compute" and any(x[i] > 5 * max(m[i], 1) and z[i] >= gate for i in (NET_IN, NET_OUT)):
        return "traffic_spike"
    if x[COST] > 3 * max(m[COST], 1e-6) and z[COST] >= gate:
        return "cost_spike"
    if rt == "disk" and x[CPU] == 0 and x[NET_IN] == 0 and x[NET_OUT] == 0:
        return "unused_volume"
    return "usage_anomaly"


def factors(x: np.ndarray, b: Baseline, gate: float) -> list[str]:
    out = []
    for i in np.argsort(-np.abs(b.z)):
        if abs(b.z[i]) < gate:
            break
        f = FEATURES[i]
        out.append(
            f"{LABELS[f]} {_fmt(f, x[i])}, usually {_fmt(f, b.median[i])} at this time of day"
        )
    return out


def _fmt(feature: str, v: float) -> str:
    if feature == "cpu_utilization":
        return f"{v:.1f}%"
    if feature == "estimated_hourly_cost":
        return f"${v:.4f}/h"
    if feature.startswith("network"):
        for unit in ("B", "KB", "MB", "GB"):
            if v < 1024:
                return f"{v:.0f} {unit}" if unit == "B" else f"{v:.1f} {unit}"
            v /= 1024
        return f"{v:.1f} TB"
    return f"{v:,.0f}"
