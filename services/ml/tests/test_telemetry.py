import json
import logging
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from opentelemetry.sdk.metrics.export import InMemoryMetricReader
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

from tesseract_ml.config import Settings
from tesseract_ml.main import create_app
from tesseract_ml.store import ModelStore
from tesseract_ml.telemetry import JsonFormatter, setup_telemetry

CONTRACT = Path(__file__).parents[1] / "contract"
TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736"


def _request():
    return json.loads((CONTRACT / "detect-request.json").read_text(encoding="utf-8"))


def test_off_without_configuration(tmp_path):
    settings = Settings(_env_file=None, otel_exporter_otlp_endpoint="", sentry_dsn="")
    assert settings.otel_exporter_otlp_endpoint is None
    assert settings.sentry_dsn is None
    app = create_app(settings, ModelStore(str(tmp_path / "models")))
    t = app.state.telemetry
    assert (t.tracing, t.metrics, t.errors) == (False, False, False)
    with TestClient(app) as c:
        assert c.get("/health").status_code == 200


def test_disabled_flag_wins(tmp_path):
    settings = Settings(
        _env_file=None,
        otel_sdk_disabled=True,
        otel_exporter_otlp_endpoint="http://localhost:4318",
    )
    app = create_app(settings, ModelStore(str(tmp_path / "models")))
    assert app.state.telemetry.tracing is False


@pytest.fixture
def traced(tmp_path):
    spans = InMemorySpanExporter()
    reader = InMemoryMetricReader()
    app = create_app(
        Settings(_env_file=None, otel_service_name="ml-test"),
        ModelStore(str(tmp_path / "models")),
        telemetry=lambda a, s: setup_telemetry(a, s, span_exporter=spans, metric_reader=reader),
    )
    with TestClient(app) as c:
        yield c, spans, reader


def test_requests_join_the_callers_trace(traced):
    client, spans, reader = traced
    assert client.get("/health").status_code == 200
    r = client.post(
        "/v1/detect",
        json=_request(),
        headers={"traceparent": f"00-{TRACE_ID}-00f067aa0ba902b7-01"},
    )
    assert r.status_code == 200

    finished = spans.get_finished_spans()
    assert finished, "no spans exported"
    # The pipeline's trace continues here; /health is never traced.
    assert {format(s.context.trace_id, "032x") for s in finished} == {TRACE_ID}
    server = [s for s in finished if s.kind.name == "SERVER"]
    assert [s.attributes.get("http.route") for s in server] == ["/v1/detect"]
    assert server[0].resource.attributes["service.name"] == "ml-test"

    data = reader.get_metrics_data()
    names = {m.name for rm in data.resource_metrics for sm in rm.scope_metrics for m in sm.metrics}
    assert any(n.startswith("http.server") for n in names), names


def test_json_logs_carry_trace_ids():
    provider = TracerProvider()
    record = logging.LogRecord("tesseract_ml", logging.INFO, __file__, 1, "hello %s", ("x",), None)
    plain = json.loads(JsonFormatter().format(record))
    assert plain["message"] == "hello x"
    assert "trace_id" not in plain
    with provider.get_tracer("test").start_as_current_span("work") as span:
        line = json.loads(JsonFormatter().format(record))
    assert line["trace_id"] == format(span.get_span_context().trace_id, "032x")
    assert line["level"] == "info"
