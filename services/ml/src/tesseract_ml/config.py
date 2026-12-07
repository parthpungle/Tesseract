"""Settings from the environment."""

import base64
from typing import Literal

from pydantic import field_validator, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    environment: Literal["development", "test", "production"] = "development"
    # file path, gs://bucket/prefix or s3://bucket/prefix
    model_store_url: str = "./models"
    # base64, 32+ bytes: signs model files so a tampered file is never unpickled.
    model_store_key: str | None = None
    # Shared bearer token the pipeline sends; /health stays open.
    ml_service_token: str | None = None
    model_cache_size: int = 2000
    model_save_interval_s: float = 900.0
    train_budget_s: float = 4.0

    # Observability (all off unless set). OTLP/HTTP endpoints, e.g. http://collector:4318.
    otel_sdk_disabled: bool = False
    otel_exporter_otlp_endpoint: str | None = None
    otel_exporter_otlp_traces_endpoint: str | None = None
    otel_exporter_otlp_metrics_endpoint: str | None = None
    otel_service_name: str = "tesseract-ml"
    otel_metric_export_interval: int = 60_000  # milliseconds
    sentry_dsn: str | None = None
    sentry_environment: str | None = None
    # Build version (git SHA): service.version and the Sentry release.
    app_version: str | None = None
    log_format: Literal["text", "json"] = "text"

    @field_validator(
        "otel_exporter_otlp_endpoint",
        "otel_exporter_otlp_traces_endpoint",
        "otel_exporter_otlp_metrics_endpoint",
        "sentry_dsn",
        "sentry_environment",
        "app_version",
        mode="before",
    )
    @classmethod
    def _blank_is_unset(cls, value: object) -> object:
        return None if value == "" else value

    @model_validator(mode="after")
    def _production_requirements(self) -> "Settings":
        if self.model_store_key is not None and len(self.store_key or b"") < 32:
            raise ValueError("MODEL_STORE_KEY must be base64 of at least 32 bytes")
        if self.environment == "production":
            missing = [
                name
                for name, value in (
                    ("ML_SERVICE_TOKEN", self.ml_service_token),
                    ("MODEL_STORE_KEY", self.model_store_key),
                )
                if not value
            ]
            if missing:
                raise ValueError(f"{', '.join(missing)} required in production")
        return self

    @property
    def store_key(self) -> bytes | None:
        if not self.model_store_key:
            return None
        try:
            return base64.b64decode(self.model_store_key, validate=True)
        except ValueError:
            return b""
