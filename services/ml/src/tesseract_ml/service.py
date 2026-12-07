"""Runs detection for a request: groups points per resource, loads and saves state.

State is cached in memory (LRU) and written back when a model is retrained,
at most every ``save_interval_s`` otherwise, on eviction and at shutdown, so
the store isn't rewritten for every resource every five minutes.

Requests for the same resource are serialised by a striped lock. Several
service instances may still race on one resource's file; the last write
wins, which only costs some relearning (state is a cache).
"""

import threading
import time
from collections import OrderedDict, defaultdict
from collections.abc import Callable
from dataclasses import dataclass

import numpy as np

from .detector import analyze
from .features import row
from .schemas import DetectRequest, DetectResponse, MetricPoint, ModelInfo
from .state import ResourceState
from .store import ModelStore

Key = tuple[str, str]
LOCK_STRIPES = 64


@dataclass
class _Entry:
    state: ResourceState
    saved_at: float
    dirty: bool = False


class DetectionService:
    def __init__(
        self,
        store: ModelStore,
        cache_size: int = 2000,
        save_interval_s: float = 900.0,
        train_budget_s: float = 4.0,
        clock: Callable[[], float] = time.monotonic,
    ):
        self.store = store
        self.cache_size = cache_size
        self.save_interval_s = save_interval_s
        # Training time one request may spend; the rest train on later requests,
        # so a fleet reaching two days of history at once can't time a request out.
        self.train_budget_s = train_budget_s
        self.clock = clock
        self._cache: OrderedDict[Key, _Entry] = OrderedDict()
        self._cache_lock = threading.Lock()
        self._locks = [threading.Lock() for _ in range(LOCK_STRIPES)]

    @property
    def cached(self) -> int:
        return len(self._cache)

    def detect(self, req: DetectRequest) -> DetectResponse:
        started = time.perf_counter()
        groups: dict[str, list[MetricPoint]] = defaultdict(list)
        for p in req.points:
            groups[p.resource_id].append(p)

        anomalies = []
        trained = reused = skipped = 0
        training_s = 0.0
        for resource_id, points in groups.items():
            key = (req.org_id, resource_id)
            times = np.array([int(p.timestamp.timestamp()) for p in points], dtype=np.int64)
            values = np.array([row(p) for p in points], dtype=float)
            with self._locks[hash(key) % LOCK_STRIPES]:
                entry = self._get(key, points[0].resource_type)
                had_model = entry.state.forest is not None
                t0 = time.perf_counter()
                outcome = analyze(
                    entry.state,
                    resource_id,
                    times,
                    values,
                    req.min_score,
                    may_train=training_s < self.train_budget_s,
                )
                if outcome.trained:
                    training_s += time.perf_counter() - t0
                entry.dirty = True
                if outcome.trained or self.clock() - entry.saved_at >= self.save_interval_s:
                    self._save(key, entry)
            trained += outcome.trained
            reused += had_model and not outcome.trained
            skipped += outcome.skipped
            if outcome.anomaly:
                anomalies.append(outcome.anomaly)

        anomalies.sort(key=lambda a: a.anomaly_score, reverse=True)
        return DetectResponse(
            anomalies=anomalies,
            model_info=ModelInfo(
                resources_analyzed=len(groups),
                models_trained=trained,
                models_reused=reused,
                skipped=skipped,
                duration_ms=round((time.perf_counter() - started) * 1000),
            ),
        )

    def flush(self) -> None:
        """Write every unsaved state (shutdown)."""
        with self._cache_lock:
            items = list(self._cache.items())
        for key, entry in items:
            with self._locks[hash(key) % LOCK_STRIPES]:
                if entry.dirty:
                    self._save(key, entry)

    def _get(self, key: Key, resource_type: str) -> _Entry:
        with self._cache_lock:
            entry = self._cache.get(key)
            if entry is not None:
                self._cache.move_to_end(key)
        if entry is None:
            state = self.store.load(*key) or ResourceState(resource_type=resource_type)
            state.resource_type = resource_type
            entry = _Entry(state=state, saved_at=self.clock())
            self._insert(key, entry)
        return entry

    def _insert(self, key: Key, entry: _Entry) -> None:
        evicted = []
        with self._cache_lock:
            self._cache[key] = entry
            while len(self._cache) > self.cache_size:
                evicted.append(self._cache.popitem(last=False))
        for k, e in evicted:
            if e.dirty:
                self._save(k, e)

    def _save(self, key: Key, entry: _Entry) -> None:
        self.store.save(*key, entry.state)
        entry.saved_at = self.clock()
        entry.dirty = False
