# @tesseract/worker

Runs Tesseract's background jobs from the BullMQ queue (phase 3 of [docs/STACK_PLAN.md](../../docs/STACK_PLAN.md)). It replaces the legacy `server/` scheduler (node-cron). All job logic lives in [`packages/pipeline`](../../packages/pipeline); this app only wires it to Redis, Postgres and logging.

```powershell
copy apps\worker\.env.example apps\worker\.env   # set DATABASE_URL and REDIS_URL
pnpm dev:worker
```

Start the API with the same `REDIS_URL` (it then defaults to `WORKER_MODE=external`). For local work without Redis, skip the worker: the API runs the pipeline in-process (`WORKER_MODE=embedded`).

## Flow

Every `COLLECT_INTERVAL_SECONDS` a `tick` job fans out per organization:

1. **collect** (per cloud account): inventory → metrics → per-resource cost samples and a daily rollup per service.
2. **detect**: rule layer (idle VM, runaway function, unattached disk, traffic and cost spikes against each resource's own baseline) plus the ML service (`services/ml`) when `ML_SERVICE_URL` is set; it stays silent on a resource until it has two days of its history, and any failure falls back to rules only. One open anomaly per resource and type.
3. **plan**: each anomaly's remediation goes through the guardrails (`packages/intelligence/src/guardrails.ts`):
   - **blocked**: wrong resource type, already done, or `do-not-terminate=true`.
   - **needs approval**: production or a policy-protected tag, a growing service, an irreversible action (`delete_disk`), not on every enabled policy's auto-approve list, confidence under the threshold, or rolled back in the last 7 days.
   - **auto**: everything else. With no policy, only `label_resource` auto-runs.
4. **execute**: claims `approved` actions with a conditional update (no double runs), snapshots disks before deleting them, retries 3 times, records savings, resolves the anomaly.

Also: `rollback`, `expire-action` (after `APPROVAL_TTL_HOURS`), `budgets`, hourly `intelligence` (classification, workload profile, growth), `prune` (metrics retention), optional `simulate-tick`. Each run is recorded in `pipeline_runs`; every action status change in `action_events`.

## Deployment

`docker/node.Dockerfile` with `--build-arg APP=worker --build-arg ENTRY=src/main.ts` builds the image. When `HEALTH_PORT` (or `PORT`, which Cloud Run sets) is set, the worker answers `GET /health` with 200 while it runs and 503 once it is shutting down, so Cloud Run and Kubernetes probes work. On Cloud Run, give it always-on CPU and a fixed instance count ([infra/terraform](../../infra/terraform/README.md) does).

## Observability

With `OTEL_EXPORTER_OTLP_ENDPOINT` set, every job gets a span (`job collect`, `job detect`, …) linked to the API request that enqueued it, plus a `tesseract.job.duration` histogram by job and outcome. Outgoing HTTP calls (the ML service, cloud APIs, Slack) appear as child spans. With `SENTRY_DSN`, a job's error is reported once its last retry fails. Log lines carry `trace_id` and `span_id`. See [packages/telemetry](../../packages/telemetry/README.md).

## Not verified yet

The BullMQ queue and the Redis Socket.IO emitter (`packages/pipeline/src/redis.ts`) typecheck but have not run against a real Redis. The live GCP, AWS and Azure adapters have not run against real accounts; their tests use mocked SDK clients. The automated tests cover the same jobs through the in-memory queue and the demo adapter.
