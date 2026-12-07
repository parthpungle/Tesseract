from datetime import datetime

import numpy as np
import pytest

from tesseract_ml.baseline import baseline
from tesseract_ml.features import FEATURES
from tesseract_ml.schemas import DetectRequest
from tesseract_ml.service import DetectionService
from tesseract_ml.state import ResourceState

from .helpers import PER_DAY, T0, business_hours_cpu, feed, series


def _arrays(points):
    times = np.array([int(p.timestamp.timestamp()) for p in points], dtype=np.int64)
    values = np.array([[getattr(p, f) for f in FEATURES] for p in points])
    return times, values


class TestBaseline:
    def test_needs_two_earlier_days(self):
        times, values = _arrays(series(PER_DAY + 100))
        assert baseline(times[:-1], values[:-1], int(times[-1]), values[-1]) is None

    def test_compares_with_the_same_time_of_day(self):
        times, values = _arrays(series(2 * PER_DAY + 132))  # day 3, 11:00 (busy)
        ts, x = int(times[-1]), values[-1].copy()
        b = baseline(times[:-1], values[:-1], ts, x)
        assert b is not None
        assert b.days == 2
        assert b.median[0] == pytest.approx(60, abs=2)
        assert abs(b.z[0]) < 3
        x[0] = 1.0
        assert baseline(times[:-1], values[:-1], ts, x).z[0] < -10

    def test_window_wraps_around_midnight(self):
        # 00:10 on day 3: 23:40 on days 1 and 2 belong to the baseline.
        times, values = _arrays(series(2 * PER_DAY + 3))
        ts = int(times[-1])
        assert datetime.fromtimestamp(ts, T0.tzinfo).hour == 0
        b = baseline(times[:-1], values[:-1], ts, values[-1])
        assert b is not None
        assert b.days == 2


class TestState:
    def test_merge_dedupes_and_keeps_the_newer_value(self):
        s = ResourceState(resource_type="compute")
        t = np.array([10, 20, 30], dtype=np.int64)
        s.merge(t, np.ones((3, len(FEATURES))))
        s.merge(np.array([30, 40], dtype=np.int64), np.full((2, len(FEATURES)), 2.0))
        assert s.times.tolist() == [10, 20, 30, 40]
        assert s.values[:, 0].tolist() == [1, 1, 2, 2]

    def test_merge_keeps_the_most_recent_history(self):
        s = ResourceState(resource_type="compute")
        s.merge(np.arange(10, dtype=np.int64), np.zeros((10, len(FEATURES))), limit=4)
        assert s.times.tolist() == [6, 7, 8, 9]


class TestDetector:
    def test_silent_and_untrained_before_two_days(self, svc: DetectionService):
        responses = feed(svc, series(PER_DAY))
        assert all(not r.anomalies for r in responses)
        assert all(r.model_info.skipped == 1 for r in responses)
        assert sum(r.model_info.models_trained for r in responses) == 0

    def test_daily_cycles_are_not_anomalies(self, svc: DetectionService):
        responses = feed(svc, series(5 * PER_DAY))
        flagged = [a for r in responses for a in r.anomalies]
        assert flagged == []
        assert sum(r.model_info.models_trained for r in responses) >= 1

    def test_cpu_collapse_in_business_hours_is_idle_instance(self, svc: DetectionService):
        history = series(3 * PER_DAY + 132)  # up to day 4, 11:00
        feed(svc, history)
        drop = series(1, cpu=lambda _: 0.5, start=len(history), seed=9)
        r = svc.detect(DetectRequest(org_id="org1", points=history[-23:] + drop))
        assert [a.anomaly_type for a in r.anomalies] == ["idle_instance"]
        a = r.anomalies[0]
        assert a.anomaly_score >= 0.9
        assert a.detectors.baseline_z >= 10
        assert a.contributing_factors[0].startswith("CPU 0.")
        assert "usually 6" in a.contributing_factors[0]

    def test_invocation_spike_is_runaway_function(self, svc: DetectionService):
        kw = {
            "resource_id": "fn1",
            "resource_type": "cloud_function",
            "cpu": lambda _: 0.0,
            "invocation_count": 200.0,
            "network_in": 0.0,
            "network_out": 0.0,
        }
        history = series(3 * PER_DAY, **kw)
        feed(svc, history)
        spike = series(1, start=len(history), seed=3, **(kw | {"invocation_count": 6000.0}))
        r = svc.detect(DetectRequest(org_id="org1", points=history[-23:] + spike))
        assert [a.anomaly_type for a in r.anomalies] == ["runaway_function"]

    def test_cost_jump_is_cost_spike(self, svc: DetectionService):
        history = series(3 * PER_DAY)
        feed(svc, history)
        spike = series(1, start=len(history), estimated_hourly_cost=0.9)
        r = svc.detect(DetectRequest(org_id="org1", points=history[-23:] + spike))
        assert "cost_spike" in [a.anomaly_type for a in r.anomalies]

    def test_training_budget_defers_training(self, store):
        svc = DetectionService(store, train_budget_s=0.0)
        responses = feed(svc, series(3 * PER_DAY))
        assert sum(r.model_info.models_trained for r in responses) == 0
        assert all(not r.anomalies for r in responses)

    def test_resources_and_orgs_are_kept_apart(self, svc: DetectionService, store):
        a = series(30, resource_id="a")
        b = series(30, resource_id="b", cpu=business_hours_cpu)
        r = svc.detect(DetectRequest(org_id="org1", points=a + b))
        assert r.model_info.resources_analyzed == 2
        svc.detect(DetectRequest(org_id="org2", points=a))
        svc.flush()
        assert store.load("org1", "a") is not None
        assert store.load("org2", "a") is not None
        assert store.load("org2", "b") is None

    def test_state_survives_a_restart(self, store):
        history = series(3 * PER_DAY)
        first = DetectionService(store)
        feed(first, history)
        first.flush()
        second = DetectionService(store)
        r = second.detect(DetectRequest(org_id="org1", points=history[-24:]))
        assert r.model_info.models_reused == 1
        assert r.model_info.models_trained == 0
        assert second.cached == 1
        assert int(store.load("org1", "r1").times[-1]) == int(history[-1].timestamp.timestamp())
