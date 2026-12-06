# @cloudsnip/api

Fastify 5 API on Postgres (Drizzle), with zod schemas that produce the OpenAPI document and the generated client in `packages/api-client`. Phase 2 of [docs/STACK_PLAN.md](../../docs/STACK_PLAN.md). It replaces `server/` (Express + Mongo), which keeps running unchanged until the web app moves over in phase 5.

## Run

```powershell
copy apps\api\.env.example apps\api\.env   # set DATABASE_URL
pnpm db:migrate
pnpm dev:api                               # http://localhost:4100, docs at /docs
```

### Background jobs (`WORKER_MODE`)

| Mode | When | What runs where |
|---|---|---|
| `embedded` | default without `REDIS_URL` | the whole pipeline runs inside the API on an in-memory queue. One process, no Redis; development only |
| `external` | default with `REDIS_URL` | the API only enqueues (BullMQ); `apps/worker` runs jobs; Socket.IO fans out through Redis |
| `off` | tests, read-only replicas | scan / rollback / simulation endpoints answer 503 |

`CLOUD_MODE=demo` (default) uses the credential-free demo adapter and gives each organization without a cloud account a "Demo project" with a small seeded fleet. See `packages/pipeline` for the job flow and `apps/worker/.env.example` for every pipeline setting.

Every `/api/*` request needs an `x-org-id: <organization uuid>` header (dev only; JWT auth replaces it in phase 4). Queries run inside `withOrg()`, so Row-Level Security applies when the API connects as the non-owner role described in `packages/db/README.md`; every query also filters `org_id` explicitly.

After changing a route schema, regenerate the spec and client (the drift test fails otherwise):

```powershell
pnpm api:generate-client
```

## Endpoint map (legacy → new)

JSON is camelCase now. Lists accept `limit` (≤200) and `offset`.

| Legacy (`server/`) | New | Notes |
|---|---|---|
| `GET /api/dashboard/summary` | same | adds `pendingApprovals`, `connectedCloudAccounts` |
| `GET /api/dashboard/resources` | `GET /api/resources`, `GET /api/resources/:id` | filter by `resourceType`, returns `total` |
| `GET /api/dashboard/anomaly-timeline` | same | |
| `GET /api/dashboard/pipeline-status` | same | from `pipeline_runs`; adds `lastRunStatus`, `lastError`, `workerMode` |
| `POST /api/dashboard/trigger-scan` | same | 202: queues collection for every enabled account (→ detect → plan). 503 when `WORKER_MODE=off` |
| `GET /api/anomalies`, `/stats`, `/heatmap` | same | anomalies embed `resource` and latest `action`; filter `severity` |
| — | `PATCH /api/anomalies/:id/feedback` | `confirmed` / `not_an_issue`, for false-positive tracking |
| `GET /api/actions`, `/savings` | same | `canApprove` / `canRollback`; filter `status` |
| — | `GET /api/actions/:id` | includes the audit trail (`events`) |
| `POST /api/actions/:id/approve` / `reject` | same | sets `approved` / `rejected` + audit event; approve queues execution. 409 if not pending |
| `POST /api/actions/:id/rollback` | same | validates (404/409), then 202 and the worker rolls back (`executing` → `rolled_back`, or back to `success` with `details.rollbackError`) |
| `GET/POST/DELETE /api/budgets` | same | body validated by `BudgetInput`; delete returns 204 |
| `GET /api/costs/trend`, `/by-service`, `/daily`, `/by-label` | same | trend is the fleet **$/hr rate** (samples averaged per resource per bucket, no double counting) |
| `GET /api/costs/forecast` + `GET /api/analytics/forecast` | `GET /api/costs/forecast` | merged; Holt smoothing in-process (ML forecasting returns in phase 7) |
| `POST /api/costs/what-if`, `GET /options` | same | `resourceId` is the resource UUID |
| `GET /api/dashboard/compliance` | `GET /api/compliance` | labels read from `tags` plus legacy `metadata.labels` |
| `GET /api/recommendations` | same | rule-based right-sizing |
| `GET /api/analytics/*` | same | `simulate-scenario` takes `{ id, scenario }` |
| — | `GET /api/analytics/kpis?days=30` | success measures: detection latency, time to fix, auto-fix rate, false-positive rate, approval wait, savings |
| `GET /api/simulation/scenarios`, `/history` | same | |
| `POST /api/simulation/trigger`, `/auto` | same | 202: synthetic metrics injected for a matching resource, then detection runs |
| Socket.IO `broadcast({type, data})` | Socket.IO, one room per org | connect with `auth: { orgId }`; events `pipeline.status`, `anomaly.detected`, `action.pending`, `action.completed`, `action.updated`, `budget.alert`, `intelligence.updated`, `simulation.triggered` |

## Tests

`pnpm --filter @cloudsnip/api test` runs against in-memory Postgres (PGlite):

- `test/api.test.ts`: every route, tenant isolation, approval races, OpenAPI uniqueness and drift.
- `test/client.test.ts`: the generated orval client against a listening server.
- `test/jobs.test.ts`: the endpoints above driving the real pipeline (demo cloud), plus Socket.IO room isolation and KPIs.
- `test/services.test.ts`: the embedded composition with real timers.
