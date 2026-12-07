"""Judge one resource's latest point.

Two detectors score it:

- an Isolation Forest trained on the resource's own recent history (up to a
  week), scored by where the point falls among the training points rather
  than against whatever else is in the request, and
- half-space trees that learn every point as it arrives.

Neither is allowed to raise an anomaly on its own: the seasonal baseline has
to agree that at least one metric is far from what's usual for this hour.
That gate is what keeps nightly jobs and daily traffic peaks quiet.
"""

import zlib
from dataclasses import dataclass

import numpy as np
from sklearn.ensemble import IsolationForest

from .baseline import DAY, MIN_DAYS, WINDOW_S, baseline
from .classify import classify, factors
from .features import as_dict, transform
from .schemas import Anomaly, DetectorScores
from .state import ResourceState
from .streaming import WARMUP, features

# No baseline exists before this much history, so no forest is needed either.
MIN_SPAN_S = MIN_DAYS * DAY - WINDOW_S
RETRAIN_GROWTH = 1.25  # retrain once history has grown by a quarter...
RETRAIN_AFTER_S = 6 * 3600  # ...or the model is six hours behind the data,
RETRAIN_JITTER_S = 3 * 3600  # spread per resource so a fleet doesn't retrain at once
Z_GATE = 4.5


@dataclass(frozen=True)
class Outcome:
    anomaly: Anomaly | None
    trained: bool
    skipped: bool


def analyze(
    state: ResourceState,
    resource_id: str,
    times: np.ndarray,
    values: np.ndarray,
    min_score: float,
    may_train: bool = True,
) -> Outcome:
    state.merge(times, values)
    ts = int(state.times[-1])
    x = state.values[-1]

    stream_score = _stream(state, ts, x)
    trained = may_train and _maybe_train(state, resource_id, ts)
    forest_score = _forest(state, x)

    b = baseline(state.times, state.values, ts, x)
    if b is None or forest_score is None:
        return Outcome(anomaly=None, trained=trained, skipped=True)

    score = max(forest_score, stream_score or 0.0)
    if b.max_abs_z < Z_GATE or score < min_score:
        return Outcome(anomaly=None, trained=trained, skipped=False)

    return Outcome(
        anomaly=Anomaly(
            resource_id=resource_id,
            anomaly_type=classify(state.resource_type, x, b, Z_GATE),
            anomaly_score=round(min(1.0, score), 4),
            contributing_factors=factors(x, b, Z_GATE),
            latest_metrics=as_dict(x),
            detectors=DetectorScores(
                isolation_forest=round(forest_score, 4),
                streaming=None if stream_score is None else round(stream_score, 4),
                baseline_z=round(b.max_abs_z, 2),
            ),
        ),
        trained=trained,
        skipped=False,
    )


def _stream(state: ResourceState, ts: int, x: np.ndarray) -> float | None:
    """Score the latest point, then learn every point not seen before."""
    new = state.times > state.stream_last_ts
    score = state.stream.score_one(features(x))
    for v in state.values[new]:
        state.stream.learn_one(features(v))
        state.stream_seen += 1
    state.stream_last_ts = ts
    return float(score) if state.stream_seen >= WARMUP else None


def _maybe_train(state: ResourceState, resource_id: str, ts: int) -> bool:
    n = len(state.times)
    if ts - int(state.times[0]) < MIN_SPAN_S:
        return False
    jitter = zlib.crc32(resource_id.encode()) % RETRAIN_JITTER_S
    stale = (
        state.forest is None
        or n >= state.forest_points * RETRAIN_GROWTH
        or ts - state.forest_trained_ts >= RETRAIN_AFTER_S + jitter
    )
    if not stale:
        return False
    train = transform(state.values)
    forest = IsolationForest(n_estimators=100, contamination="auto", random_state=42)
    forest.fit(train)
    state.forest = forest
    state.forest_scores = np.sort(forest.score_samples(train))
    state.forest_trained_ts = ts
    state.forest_points = n
    return True


def _forest(state: ResourceState, x: np.ndarray) -> float | None:
    if state.forest is None or state.forest_scores is None:
        return None
    s = state.forest.score_samples(transform(x[None, :]))[0]
    # Share of training points that look more normal than this one.
    return float(np.mean(state.forest_scores > s))
