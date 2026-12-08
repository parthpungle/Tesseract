# @tesseract/api

Fastify 5 API on Postgres (Drizzle), with zod schemas that produce the OpenAPI document and the generated client in `packages/api-client`. Phases 2–4 of [docs/STACK_PLAN.md](../../docs/STACK_PLAN.md). It replaces `server/` (Express + Mongo), which keeps running unchanged until the web app moves over in phase 5.

## Run

```powershell
copy apps\api\.env.example apps\api\.env   # set DATABASE_URL
pnpm db:migrate
pnpm dev:api                               # http://localhost:4100, docs at /docs
```

No database handy? `pnpm dev:demo` starts the same API on in-memory Postgres (PGlite) with the demo cloud and the embedded pipeline. Data is lost on restart; for local frontend work only (`apps/web/README.md`).

### Background jobs (`WORKER_MODE`)

| Mode | When | What runs where |
|---|---|---|
| `embedded` | default without `REDIS_URL` | the whole pipeline runs inside the API on an in-memory queue. One process, no Redis; development only |
| `external` | default with `REDIS_URL` | the API only enqueues (BullMQ); `apps/worker` runs jobs; Socket.IO fans out through Redis |
| `off` | tests, read-only replicas | scan / rollback / simulation endpoints answer 503 |

`CLOUD_MODE=demo` (default) uses the credential-free demo adapter and gives each organization without a cloud account a "Demo project" with a small seeded fleet. See `packages/pipeline` for the job flow and `apps/worker/.env.example` for every pipeline setting.

## Auth, organizations and roles

Every `/api/*` request needs `Authorization: Bearer <token>`, where the token is either a JWT from your identity provider or an organization API key (`csk_…`). Org-scoped routes also take `x-org-id: <organization uuid>`; it can be left out by API keys and by users who belong to exactly one organization. Queries run inside `withOrg()`, so Row-Level Security applies when the API connects as the non-owner role described in `packages/db/README.md`; every query also filters `org_id` explicitly.

**Sign-in (`AUTH_MODE`)**

| Mode | Use | Setup |
|---|---|---|
| `dev` (default) | local work, tests | `POST /auth/dev/token {"email": "you@example.com"}` returns a 12 h token for that email. Refused when `NODE_ENV=production` |
| `oidc` | production | Any provider issuing JWT access tokens: WorkOS AuthKit, Clerk, Auth0, Okta… Set `AUTH_ISSUER`, `AUTH_JWKS_URL` and usually `AUTH_AUDIENCE`. The token must carry `email` and `email_verified`: add them in the provider's access-token / JWT template (WorkOS "JWT templates", Clerk "Customize session token") |

Users are created on their first request, keyed by the token's `sub`. An existing user row with the same email and no subject (e.g. migrated) is claimed only by a verified email.

Local walkthrough:

```powershell
$t = (irm -Method Post http://localhost:4100/auth/dev/token -ContentType application/json -Body '{"email":"me@example.com"}').token
irm -Method Post http://localhost:4100/api/orgs -Headers @{Authorization="Bearer $t"} -ContentType application/json -Body '{"name":"My team"}'
irm http://localhost:4100/api/dashboard/summary -Headers @{Authorization="Bearer $t"}
```

**Roles** (CASL rules in `packages/shared/src/permissions.ts`, shared with the web app):

| Role | Can |
|---|---|
| `viewer` | read everything except invites and API keys; what-if maths |
| `approver` | + approve / reject / roll back actions, anomaly feedback, trigger scans |
| `admin` | + budgets, simulations, organization settings, members, invites, API keys |

Mutating routes declare `config: { permission: [action, subject] }`; the server refuses to start if one doesn't, and the OpenAPI description of each route states the role it needs. API keys act with their role but can never change members, invites, keys or organization settings. An organization always keeps at least one admin.

**Audit:** approvals, rejections and rollbacks record the user (`decidedBy`, `events[].actorUserId`) or the API key (`events[].actorApiKeyId`).

| Endpoint | Who | |
|---|---|---|
| `GET /api/me` | user | profile and organizations with roles |
| `POST /api/orgs` | user | create an organization; you become admin |
| `POST /api/invites/accept` | user | join with an invite token (email must match) |
| `GET/PATCH /api/org` | any / admin | current organization, rename |
| `GET /api/org/members`, `PATCH`/`DELETE /api/org/members/:userId` | any / admin | list, change role, remove |
| `POST /api/org/leave` | user | leave (not the last admin) |
| `GET/POST/DELETE /api/org/invites` | admin | emailed when an email provider is configured (`emailSent`); token also returned once with an `acceptUrl` (`WEB_APP_URL/invite#token=…`) |
| `GET/POST/DELETE /api/org/api-keys` | admin | key returned once; optional `expiresInDays` |
| `GET /api/integrations` | any | what the server can send through, connected workspaces, channels and their last delivery |
| `POST /api/integrations/slack/install`, `POST /api/integrations/teams/link-code`, `DELETE /api/integrations/:id` | admin (not API keys) | connect or disconnect Slack and Teams |
| `POST/PATCH/DELETE /api/integrations/channels…`, `POST …/channels/:id/test` | admin (not API keys) | routing rules: events, minimum severity, on/off; send a test |

Slack and Teams call back on `/integrations/slack/oauth/callback`, `/integrations/slack/interactions` and `/integrations/teams/messages` (outside `/api`, verified by Slack signatures and Bot Framework JWTs). Setup: [docs/NOTIFICATIONS.md](../../docs/NOTIFICATIONS.md).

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
| Socket.IO `broadcast({type, data})` | Socket.IO, one room per org | connect with `auth: { token, orgId }` (same rules as HTTP; sockets are re-checked every 5 min and dropped when the token expires, the key is revoked or the member is removed); events `pipeline.status`, `anomaly.detected`, `action.pending`, `action.completed`, `action.updated`, `budget.alert`, `intelligence.updated`, `simulation.triggered` |

## Deployment and observability

`docker/node.Dockerfile` builds the image (it runs `src/server.ts` with tsx, no build step); [infra/terraform](../../infra/terraform/README.md) deploys it to Cloud Run with `AUTH_MODE=oidc` and `WORKER_MODE=external`. The same image runs the database migrations (the `migrate` job).

`src/instrument.ts` is imported first in `server.ts` and starts [`@tesseract/telemetry`](../../packages/telemetry/README.md): with `OTEL_EXPORTER_OTLP_ENDPOINT` set, every request gets a span named after its route (Fastify instrumentation), outgoing HTTP calls are traced, and the trace context travels with each BullMQ job to the worker. `SENTRY_DSN` reports 5xx errors and crashes. Log lines carry `trace_id` and `span_id`. `/health` is not traced.

## Tests

`pnpm --filter @tesseract/api test` runs against in-memory Postgres (PGlite):

- `test/api.test.ts`: every route, tenant isolation, approval races, OpenAPI uniqueness and drift.
- `test/auth.test.ts`: sign-in and provisioning, roles per route, members and the last-admin guard, invites, API keys and audit.
- `test/tokens.test.ts`: OIDC verification against a local JWKS, and auth config checks.
- `test/client.test.ts`: the generated orval client against a listening server.
- `test/jobs.test.ts`: the endpoints above driving the real pipeline (demo cloud), plus Socket.IO room isolation and KPIs.
- `test/services.test.ts`: the embedded composition with real timers.
