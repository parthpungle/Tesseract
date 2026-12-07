"""Request and response models: the service's contract with the pipeline.

The JSON fixtures in ``contract/`` are checked against these models here and
against the pipeline's zod schemas in TypeScript, so the two sides can't drift.
"""

from datetime import datetime
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints

# Org and resource ids become storage paths, so keep them to a safe alphabet.
Id = Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$")]
Metric = Annotated[float, Field(ge=0, allow_inf_nan=False)]

AnomalyType = Literal[
    "idle_instance",
    "runaway_function",
    "unused_volume",
    "traffic_spike",
    "cost_spike",
    "usage_anomaly",
]


class _Model(BaseModel):
    model_config = ConfigDict(extra="forbid")


class MetricPoint(_Model):
    """One 5-minute bucket of one resource's metrics."""

    resource_id: Id
    resource_type: Annotated[str, StringConstraints(max_length=64)]
    timestamp: datetime
    cpu_utilization: Metric = 0.0
    invocation_count: Metric = 0.0
    network_in: Metric = 0.0
    network_out: Metric = 0.0
    estimated_hourly_cost: Metric = 0.0


class DetectRequest(_Model):
    org_id: Id
    points: list[MetricPoint] = Field(max_length=500_000)
    min_score: float = Field(0.5, ge=0, le=1)


class DetectorScores(_Model):
    """What each detector said about the latest point."""

    isolation_forest: float | None = Field(
        description="Share of the resource's training points that look more normal (0-1)."
    )
    streaming: float | None = Field(
        description="Half-space trees score (0-1); null while the stream is warming up."
    )
    baseline_z: float = Field(
        description="Largest robust z-score against the same time of day on earlier days."
    )


class Anomaly(_Model):
    resource_id: str
    anomaly_type: AnomalyType
    anomaly_score: float = Field(ge=0, le=1)
    contributing_factors: list[str]
    latest_metrics: dict[str, float]
    detectors: DetectorScores


class ModelInfo(_Model):
    resources_analyzed: int
    models_trained: int
    models_reused: int
    skipped: int = Field(description="Resources without enough history to judge yet.")
    duration_ms: int


class DetectResponse(_Model):
    anomalies: list[Anomaly]
    model_info: ModelInfo


class SeriesPoint(_Model):
    ds: datetime
    y: Metric


class ForecastRequest(_Model):
    """An hourly series (gaps are interpolated) and how far to forecast."""

    series: list[SeriesPoint] = Field(min_length=6, max_length=24 * 90)
    horizon: int = Field(168, ge=1, le=24 * 31)
    level: int = Field(80, ge=50, le=99, description="Prediction interval, percent.")


class ForecastPoint(_Model):
    ds: datetime
    yhat: float
    yhat_lower: float
    yhat_upper: float


class ForecastResponse(_Model):
    forecast: list[ForecastPoint]
    method: str


class Health(_Model):
    status: Literal["ok"]
    version: str
    models_cached: int
    store: str
