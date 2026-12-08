"""HTTP API. Run with ``uvicorn --factory tesseract_ml.main:create_app``."""

import hmac
import logging
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from importlib.metadata import version
from typing import Annotated

from fastapi import Depends, FastAPI, HTTPException, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer

from .config import Settings
from .forecast import NotEnoughDataError, forecast
from .schemas import DetectRequest, DetectResponse, ForecastRequest, ForecastResponse, Health
from .service import DetectionService
from .store import ModelStore
from .telemetry import Telemetry, setup_telemetry

log = logging.getLogger("tesseract_ml")


def create_app(
    settings: Settings | None = None,
    store: ModelStore | None = None,
    telemetry: Callable[[FastAPI, Settings], Telemetry] = setup_telemetry,
) -> FastAPI:
    """Build the app. `telemetry` instruments it (tests pass in-memory exporters)."""
    settings = settings or Settings()
    store = store or ModelStore(settings.model_store_url, settings.store_key)
    service = DetectionService(
        store,
        cache_size=settings.model_cache_size,
        save_interval_s=settings.model_save_interval_s,
        train_budget_s=settings.train_budget_s,
    )
    if settings.ml_service_token is None:
        log.warning("ML_SERVICE_TOKEN not set: /v1 endpoints accept unauthenticated requests")

    @asynccontextmanager
    async def lifespan(_: FastAPI) -> AsyncIterator[None]:
        yield
        service.flush()
        app.state.telemetry.shutdown()

    app = FastAPI(
        title="Tesseract ML",
        version=version("tesseract-ml"),
        description="Anomaly detection and cost forecasting for the Tesseract pipeline.",
        lifespan=lifespan,
    )
    app.state.service = service
    bearer = HTTPBearer(auto_error=False)

    def authorize(
        creds: Annotated[HTTPAuthorizationCredentials | None, Depends(bearer)],
    ) -> None:
        expected = settings.ml_service_token
        if expected is None:
            return
        if creds is None or not hmac.compare_digest(creds.credentials, expected):
            raise HTTPException(
                status.HTTP_401_UNAUTHORIZED,
                "Missing or wrong bearer token",
                headers={"WWW-Authenticate": "Bearer"},
            )

    @app.get("/health", tags=["ops"])
    def health() -> Health:
        return Health(
            status="ok",
            version=app.version,
            models_cached=service.cached,
            store=store.backend,
        )

    # Sync handlers: FastAPI runs them in its thread pool, so model fitting
    # doesn't block the event loop.
    @app.post("/v1/detect", tags=["detection"], dependencies=[Depends(authorize)])
    def detect(req: DetectRequest) -> DetectResponse:
        return service.detect(req)

    @app.post("/v1/forecast", tags=["forecasting"], dependencies=[Depends(authorize)])
    def cost_forecast(req: ForecastRequest) -> ForecastResponse:
        try:
            return forecast(req)
        except NotEnoughDataError as err:
            raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, str(err)) from err

    # Last, so the instrumentation wraps every route.
    app.state.telemetry = telemetry(app, settings)
    return app
