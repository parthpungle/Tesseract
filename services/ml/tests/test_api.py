import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from tesseract_ml.config import Settings
from tesseract_ml.main import create_app
from tesseract_ml.schemas import DetectRequest, DetectResponse, ForecastRequest, ForecastResponse
from tesseract_ml.store import ModelStore

CONTRACT = Path(__file__).parents[1] / "contract"
TOKEN = "test-token"
AUTH = {"Authorization": f"Bearer {TOKEN}"}


@pytest.fixture
def client(tmp_path):
    settings = Settings(ml_service_token=TOKEN, _env_file=None)
    app = create_app(settings, ModelStore(str(tmp_path / "models")))
    with TestClient(app) as c:
        yield c


def _fixture(name: str):
    return json.loads((CONTRACT / name).read_text(encoding="utf-8"))


def test_health_needs_no_token(client):
    r = client.get("/health")
    assert r.status_code == 200
    assert r.json() | {"version": "x"} == {
        "status": "ok",
        "version": "x",
        "models_cached": 0,
        "store": "file",
    }


@pytest.mark.parametrize("headers", [{}, {"Authorization": "Bearer wrong"}])
def test_v1_needs_the_token(client, headers):
    r = client.post("/v1/detect", json=_fixture("detect-request.json"), headers=headers)
    assert r.status_code == 401


def test_detect(client):
    r = client.post("/v1/detect", json=_fixture("detect-request.json"), headers=AUTH)
    assert r.status_code == 200
    body = DetectResponse.model_validate(r.json())
    # Two hours of history: nothing to judge against yet.
    assert body.anomalies == []
    assert body.model_info.resources_analyzed == 2
    assert body.model_info.skipped == 2
    assert client.get("/health").json()["models_cached"] == 2


@pytest.mark.parametrize("bad_id", ["../etc", "a/b", "", "x" * 200])
def test_ids_are_restricted(client, bad_id):
    req = _fixture("detect-request.json")
    req["org_id"] = bad_id
    assert client.post("/v1/detect", json=req, headers=AUTH).status_code == 422


def test_negative_metrics_are_rejected(client):
    req = _fixture("detect-request.json")
    req["points"][0]["cpu_utilization"] = -1
    assert client.post("/v1/detect", json=req, headers=AUTH).status_code == 422


def test_forecast(client):
    r = client.post("/v1/forecast", json=_fixture("forecast-request.json"), headers=AUTH)
    assert r.status_code == 200
    body = ForecastResponse.model_validate(r.json())
    assert len(body.forecast) == _fixture("forecast-request.json")["horizon"]


def test_forecast_with_too_little_data(client):
    req = _fixture("forecast-request.json")
    req["series"] = [{"ds": f"2026-11-02T00:{m:02d}:00Z", "y": 1} for m in range(0, 60, 10)]
    r = client.post("/v1/forecast", json=req, headers=AUTH)
    assert r.status_code == 422
    assert "hours of history" in r.json()["detail"]


class TestContract:
    """The fixtures the TypeScript client is tested against must match these models."""

    def test_detect_fixtures(self):
        DetectRequest.model_validate(_fixture("detect-request.json"))
        DetectResponse.model_validate(_fixture("detect-response.json"))

    def test_forecast_fixtures(self):
        ForecastRequest.model_validate(_fixture("forecast-request.json"))
        ForecastResponse.model_validate(_fixture("forecast-response.json"))
