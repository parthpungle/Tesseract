# @tesseract/telemetry

Observability for the API and the worker: OpenTelemetry traces and metrics, Sentry error reports, and trace ids in log lines. Everything is off until configured, and nothing here can fail a request or a job.

| Variable | Effect |
| --- | --- |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | Traces and metrics over OTLP/HTTP (protobuf) to this base URL, e.g. `http://localhost:4318` for a local OpenTelemetry Collector |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` | One signal only, full URLs |
| `OTEL_EXPORTER_OTLP_HEADERS` | Headers for the exporters, e.g. `x-honeycomb-team=...` |
| `OTEL_SERVICE_NAME` | Overrides `tesseract-api` / `tesseract-worker` |
| `OTEL_METRIC_EXPORT_INTERVAL` | Milliseconds between metric exports (default 60000) |
| `OTEL_SDK_DISABLED=true` | Turns OpenTelemetry off even when an endpoint is set |
| `SENTRY_DSN` | Errors to Sentry: 5xx responses, a job's final failed attempt, uncaught exceptions and unhandled rejections |
| `SENTRY_ENVIRONMENT`, `SENTRY_RELEASE` | Default to `NODE_ENV` and `APP_VERSION` |
| `APP_VERSION` | `service.version` on every span and metric; the Docker images set it to the git SHA |

## What is recorded

- **HTTP:** a server span per request, named after the Fastify route (`GET /api/anomalies`), and `http.server.request.duration`. Health checks are not traced. Outgoing `fetch`/undici and `http` calls (the ML service, cloud SDKs, Slack, Teams, Resend) are client spans, and they carry `traceparent`, so the ML service's spans join the same trace.
- **Jobs:** BullMQ carries the trace context from the API (producer) to the worker (consumer) through `bullmq-otel`. Each handler runs inside a `job <name>` span with `tesseract.job.*` attributes, and `tesseract.job.duration` records its duration by job name and outcome. This works the same on the in-memory queue in embedded mode.
- **Logs:** `traceLogFields` is a pino `mixin`, so every line logged inside a span has `trace_id`, `span_id` and `trace_flags`.
- **Errors:** Sentry runs errors-only (no performance tracing, no default PII). Each report carries the active `trace_id` as a tag.

## Use

```ts
// src/instrument.ts: imported first, before Fastify or any HTTP client is loaded
import { startTelemetry } from "@tesseract/telemetry/node";
export const telemetry = startTelemetry({ serviceName: "tesseract-api" });

// anywhere
import { captureException, traceLogFields } from "@tesseract/telemetry";
```

`startTelemetry` returns `{ tracing, metrics, errors, shutdown() }`; call `shutdown()` on exit to flush. `@tesseract/telemetry` itself depends only on `@opentelemetry/api`, so packages like `pipeline` use `traceJob` and `captureException` without pulling in the SDK; they are no-ops until `startTelemetry` runs.

## Tests

`pnpm --filter @tesseract/telemetry test` checks that nothing starts without configuration, that bad values are rejected, and, with an in-memory span exporter and metric reader, the job spans, the duration histogram, log fields and Sentry reporting.
