# Tesseract ML

Anomaly detection and cost forecasting for the Tesseract pipeline. A FastAPI
service in Python 3.12, managed with [uv](https://docs.astral.sh/uv/).
It replaces the Flask `ml-service/`, which has been removed (it is in git
history before the commit that removed it).

```bash
cd services/ml
uv sync                      # creates .venv from uv.lock
uv run pytest                # tests
uv run ruff check . && uv run ruff format --check .
pnpm dev:ml                  # from the repo root: http://localhost:5001 with reload
```

The API and worker use it when `ML_SERVICE_URL` is set (the API defaults to
`http://localhost:5001`). Without it, detection uses the rule layer only and
cost forecasts use Holt smoothing; nothing fails.

## Endpoints

| | |
|---|---|
| `GET /health` | Liveness, version, models cached, storage backend. No token. |
| `POST /v1/detect` | Points for an organization's resources (the pipeline sends the last two hours). Returns anomalies for each resource's latest point. |
| `POST /v1/forecast` | An hourly cost series; returns a forecast with a prediction interval. |
| `GET /docs` | OpenAPI UI. |

When `ML_SERVICE_TOKEN` is set, `/v1/*` requires `Authorization: Bearer <token>`.
The request and response shapes are pinned by the fixtures in `contract/`,
which both this service's tests and the TypeScript client's tests
(`packages/pipeline/src/ml.test.ts`) validate.

## How detection works

For every resource the service keeps up to a week of 5-minute points, an
Isolation Forest and a half-space-trees stream, merged from each request (the
pipeline only sends a two-hour window).

1. **Isolation Forest** is trained on the resource's own history, after the
   history spans two days. It retrains when the history grows by a quarter or
   the model is six hours old, plus a per-resource offset of up to three hours
   so a fleet doesn't retrain at once. A point's score is the share of
   training points that look more normal than it does.
2. **Half-space trees** (river) learn every new point as it arrives, so a
   change shows up between retrains. Their score counts after about eight hours
   of points.
3. **Seasonal baseline.** Neither detector can raise an anomaly alone. The latest
   value must also be far from the values within 45 minutes of the same time of day
   on earlier days: a robust z-score (median and MAD) of at least 4.5 on some
   metric. This is what keeps nightly jobs and daily traffic peaks quiet.
   Without two earlier days there is no baseline and the service says
   nothing; the pipeline's rule layer covers known patterns from the start.

The reported score is the higher of the two detector scores. The anomaly type
comes from which metric moved and how (CPU collapse on a VM: `idle_instance`;
invocations 5x usual on a function: `runaway_function`; and so on). Each
anomaly lists the metrics that moved, for example
`CPU 0.5%, usually 60.1% at this time of day`.

## Forecasting

statsforecast `AutoETS`. With two days or more of history it models the daily
season (`season_length=24`), with less it fits level and trend only. Gaps are
interpolated onto an hourly grid and forecasts are clipped at zero.

## Model storage

`MODEL_STORE_URL` is a folder (default `./models`), `gs://bucket/prefix`
(install the `gcs` extra, as the Docker image does) or `s3://bucket/prefix`
(`s3` extra). Files are `<org>/<resource>.bin`. They're pickles, and loading
a pickle runs code, so with `MODEL_STORE_KEY` set each file carries an
HMAC-SHA256 and a file that fails the check is ignored, not loaded.
Production refuses to start without the key or a token.

State is a cache. It's written when a model is retrained, every 15 minutes
otherwise, on eviction from the in-memory cache and at shutdown. Losing it
only means resources are relearned. Run one worker process per instance
(the cache is per process) and scale with instances.

To bound request time, one request spends at most `TRAIN_BUDGET_S` (4 s)
training. Resources over the budget train on the next requests.

## Configuration

See `.env.example`. Dependencies resolve only to releases published before
`tool.uv.exclude-newer` in `pyproject.toml`. Move that date forward
deliberately when upgrading, then run `uv lock --upgrade`.

## Observability

All optional and off by default (`src/tesseract_ml/telemetry.py`):

- `OTEL_EXPORTER_OTLP_ENDPOINT` (or the `_TRACES_` / `_METRICS_` variants):
  OpenTelemetry traces and `http.server.*` metrics over OTLP/HTTP. Requests
  join the caller's trace through the `traceparent` header, so a pipeline
  run shows its ML calls. `/health` is not traced.
- `SENTRY_DSN`: unhandled errors to Sentry, tagged with `SENTRY_ENVIRONMENT`
  and `APP_VERSION`.
- `LOG_FORMAT=json`: one JSON object per log line, with `trace_id` and
  `span_id` when a request is traced (the Terraform deployment sets it).
