"""Synthetic metric series for tests."""

from collections.abc import Callable
from datetime import UTC, datetime, timedelta

import numpy as np

from tesseract_ml.schemas import DetectRequest, MetricPoint
from tesseract_ml.service import DetectionService

T0 = datetime(2026, 11, 2, tzinfo=UTC)  # a Monday, midnight UTC
STEP = timedelta(minutes=5)
PER_DAY = 288


def business_hours_cpu(t: datetime) -> float:
    """Busy 09:00-17:00 UTC, quiet otherwise."""
    return 60.0 if 9 <= t.hour < 17 else 15.0


def series(
    n: int,
    *,
    cpu: Callable[[datetime], float] = business_hours_cpu,
    resource_id: str = "r1",
    resource_type: str = "compute",
    start: int = 0,
    seed: int = 1,
    **fixed: float,
) -> list[MetricPoint]:
    rng = np.random.default_rng(seed)
    base = {
        "invocation_count": 0.0,
        "network_in": 5e6,
        "network_out": 3e6,
        "estimated_hourly_cost": 0.13,
    } | fixed
    points = []
    for i in range(start, start + n):
        t = T0 + i * STEP
        points.append(
            MetricPoint(
                resource_id=resource_id,
                resource_type=resource_type,
                timestamp=t,
                cpu_utilization=max(0.0, cpu(t) + rng.normal(0, 2)),
                **{k: v * (1 + rng.normal(0, 0.03)) if v else v for k, v in base.items()},
            )
        )
    return points


def feed(svc: DetectionService, points: list[MetricPoint], org: str = "org1", every: int = 12):
    """Send points the way the pipeline does: a sliding 2-hour window per call."""
    responses = []
    for end in range(24, len(points) + 1, every):
        responses.append(svc.detect(DetectRequest(org_id=org, points=points[end - 24 : end])))
    return responses
