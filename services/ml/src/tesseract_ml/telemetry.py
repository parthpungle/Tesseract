"""Optional tracing, metrics, error reporting and JSON logs.

Everything is off unless configured:

* ``OTEL_EXPORTER_OTLP_ENDPOINT`` (or the ``_TRACES_``/``_METRICS_`` variants):
  request traces and HTTP metrics over OTLP/HTTP, with trace context taken
  from the pipeline's ``traceparent`` header so ML calls join its traces.
* ``SENTRY_DSN``: unhandled errors to Sentry (errors only; tracing stays
  with OpenTelemetry).
* ``LOG_FORMAT=json``: one JSON object per log line, with trace and span ids.
"""

from __future__ import annotations

import json
import logging
from dataclasses import dataclass, field
from datetime import UTC, datetime
from importlib.metadata import version
from typing import TYPE_CHECKING

from opentelemetry import trace

if TYPE_CHECKING:
    from fastapi import FastAPI
    from opentelemetry.sdk.metrics import MeterProvider
    from opentelemetry.sdk.metrics.export import MetricReader
    from opentelemetry.sdk.trace import TracerProvider
    from opentelemetry.sdk.trace.export import SpanExporter

    from .config import Settings

log = logging.getLogger("tesseract_ml")

# Health checks only add noise to traces.
EXCLUDED_URLS = "health"


class JsonFormatter(logging.Formatter):
    """One JSON object per record; adds the active trace and span ids."""

    def format(self, record: logging.LogRecord) -> str:
        out: dict[str, object] = {
            "time": datetime.fromtimestamp(record.created, UTC).isoformat(),
            "level": record.levelname.lower(),
            "logger": record.name,
            "message": record.getMessage(),
        }
        ctx = trace.get_current_span().get_span_context()
        if ctx.is_valid:
            out["trace_id"] = format(ctx.trace_id, "032x")
            out["span_id"] = format(ctx.span_id, "016x")
        if record.exc_info:
            out["exc_info"] = self.formatException(record.exc_info)
        return json.dumps(out, default=str)


def configure_logging(log_format: str) -> None:
    """Switch the app's and uvicorn's loggers to JSON. Text is left as uvicorn set it."""
    if log_format != "json":
        return
    handler = logging.StreamHandler()
    handler.setFormatter(JsonFormatter())
    root = logging.getLogger()
    root.handlers = [handler]
    root.setLevel(logging.INFO)
    # Runs after uvicorn configured its own loggers (the app is built by a factory).
    for name in ("uvicorn", "uvicorn.error", "uvicorn.access"):
        logger = logging.getLogger(name)
        logger.handlers = [handler]
        logger.propagate = False


@dataclass
class Telemetry:
    tracing: bool = False
    metrics: bool = False
    errors: bool = False
    tracer_provider: TracerProvider | None = None
    meter_provider: MeterProvider | None = None
    _sentry: bool = field(default=False, repr=False)

    def shutdown(self) -> None:
        """Flush pending spans, metrics and events."""
        if self.tracer_provider is not None:
            self.tracer_provider.shutdown()
        if self.meter_provider is not None:
            self.meter_provider.shutdown()
        if self._sentry:
            import sentry_sdk

            sentry_sdk.flush(timeout=2)


def _signal_endpoint(base: str | None, specific: str | None, path: str) -> str | None:
    if specific:
        return specific
    if base:
        return f"{base.rstrip('/')}/{path}"
    return None


_global_provider_set = False


def setup_telemetry(
    app: FastAPI,
    settings: Settings,
    *,
    span_exporter: SpanExporter | None = None,
    metric_reader: MetricReader | None = None,
) -> Telemetry:
    """Instrument ``app`` as configured. Exporter arguments are for tests."""
    global _global_provider_set  # one global tracer provider per process

    configure_logging(settings.log_format)
    otel_on = not settings.otel_sdk_disabled
    traces_url = _signal_endpoint(
        settings.otel_exporter_otlp_endpoint,
        settings.otel_exporter_otlp_traces_endpoint,
        "v1/traces",
    )
    metrics_url = _signal_endpoint(
        settings.otel_exporter_otlp_endpoint,
        settings.otel_exporter_otlp_metrics_endpoint,
        "v1/metrics",
    )
    result = Telemetry(
        tracing=otel_on and bool(span_exporter or traces_url),
        metrics=otel_on and bool(metric_reader or metrics_url),
        errors=bool(settings.sentry_dsn),
    )
    app_version = settings.app_version or version("tesseract-ml")

    if result.tracing or result.metrics:
        from opentelemetry.instrumentation.fastapi import FastAPIInstrumentor
        from opentelemetry.sdk.resources import Resource

        resource = Resource.create(
            {
                "service.name": settings.otel_service_name,
                "service.version": app_version,
                "deployment.environment.name": settings.environment,
            }
        )
        if result.tracing:
            from opentelemetry.sdk.trace import TracerProvider
            from opentelemetry.sdk.trace.export import BatchSpanProcessor, SimpleSpanProcessor

            provider = TracerProvider(resource=resource)
            if span_exporter is not None:
                provider.add_span_processor(SimpleSpanProcessor(span_exporter))
            else:
                from opentelemetry.exporter.otlp.proto.http.trace_exporter import (
                    OTLPSpanExporter,
                )

                provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter(traces_url)))
            result.tracer_provider = provider
            if not _global_provider_set:
                # Lets code use trace.get_tracer() and puts trace ids in JSON logs.
                trace.set_tracer_provider(provider)
                _global_provider_set = True
        if result.metrics:
            from opentelemetry.sdk.metrics import MeterProvider
            from opentelemetry.sdk.metrics.export import PeriodicExportingMetricReader

            if metric_reader is None:
                from opentelemetry.exporter.otlp.proto.http.metric_exporter import (
                    OTLPMetricExporter,
                )

                metric_reader = PeriodicExportingMetricReader(
                    OTLPMetricExporter(metrics_url),
                    export_interval_millis=settings.otel_metric_export_interval,
                )
            result.meter_provider = MeterProvider(resource=resource, metric_readers=[metric_reader])
        FastAPIInstrumentor.instrument_app(
            app,
            tracer_provider=result.tracer_provider,
            meter_provider=result.meter_provider,
            excluded_urls=EXCLUDED_URLS,
        )

    if result.errors:
        import sentry_sdk

        sentry_sdk.init(
            dsn=settings.sentry_dsn,
            environment=settings.sentry_environment or settings.environment,
            release=settings.app_version,
            traces_sample_rate=None,  # errors only
            send_default_pii=False,
        )
        result._sentry = True

    if result.tracing or result.metrics or result.errors:
        log.info(
            "telemetry on: tracing=%s metrics=%s errors=%s",
            result.tracing,
            result.metrics,
            result.errors,
        )
    return result
