# Tesseract — Stack & Frontend Design Plan (production SaaS)

## Context
Tesseract (see `PROBLEM_STATEMENT.md`) detects cloud cost anomalies every few minutes, explains them, auto-remediates with approval/rollback, and shows a FinOps dashboard. The current repo is a working single-tenant GCP demo:

- **client/**: React 19, Vite 8, Tailwind v4, Recharts 3, React Router 7, Radix bits, framer-motion, three.js background, Socket.IO client, hand-rolled `useCostData` polling + Context.
- **server/**: Express 5, Mongoose 9 / MongoDB, node-cron, Socket.IO, GCP SDKs, Slack webhooks (link-only buttons).
- **ml-service/**: Flask + scikit-learn IsolationForest (per-resource, joblib) + Prophet.

Goal: move to a **production-grade, multi-tenant SaaS** with a **clean ops-console UI**. For every layer the plan shows *current → recommended* and the library to use at each step. Rule of thumb: keep what already fits (React, Vite, Tailwind, Radix, Socket.IO, TypeScript), replace what blocks production (MongoDB for time-series + audit, node-cron, Flask, untyped API, no auth, no tests).

---

## 1. Stack comparison (current vs recommended)

| Layer | Current | Recommended | Why |
|---|---|---|---|
| Repo | two folders, npm | **pnpm workspaces + Turborepo** (`apps/web`, `apps/api`, `apps/worker`, `services/ml`, `packages/shared`) | Share types/schemas, cached builds |
| FE framework | React 19 + Vite | **Keep React 19 + Vite** (SPA) | Auth-gated dashboard; no SEO need → Next.js adds little. Marketing site, if any, separate (Astro). |
| Routing | React Router 7 | **TanStack Router** (alt: keep RR7) | Type-safe routes + search params (filters, date range in URL), loaders integrate with TanStack Query |
| Server state | custom `useCostData` polling + Context | **TanStack Query v5** | Caching, refetch, optimistic approve/reject, WS-driven invalidation |
| Client state | Context | **Zustand** (UI only: sidebar, selected tenant, command palette) | Small, no boilerplate |
| UI kit | Tailwind v4 + some Radix | **Tailwind v4 + shadcn/ui (Radix primitives)** + `cva`, `tailwind-merge` | Already half there; owned, accessible components |
| Fonts | Outfit + Fira Code (CSS stack only) | **IBM Plex Sans + IBM Plex Mono** via `@fontsource/*` (matches SmartHire) | Consistent look across your projects; Plex Mono is very legible for numbers |
| Icons | lucide + carbon + radix-icons | **lucide-react only** | One consistent set |
| Charts | Recharts | **Recharts** for KPI/area/bar/pie; **Apache ECharts (`echarts-for-react`)** for heatmap & large time-series (zoom/brush) | Recharts struggles with 10k+ points and heatmaps |
| Tables | custom | **TanStack Table v8** + **TanStack Virtual** | Sort/filter/paginate/virtualize resources & actions |
| Forms | ad hoc | **react-hook-form + zod** (`@hookform/resolvers`) | Budgets, policies, what-if inputs; zod shared with backend |
| Dates | date-fns | **Keep date-fns** (+ `date-fns-tz`) | Fine |
| Animation | framer-motion + three.js | **motion** (framer-motion) for micro-interactions only; **drop three.js** | Ops console: fast, calm, no GPU background |
| Toasts / ⌘K | custom | **sonner**, **cmdk** | |
| Theming | hard-coded dark | **next-themes** (already installed) + CSS tokens, light + dark | |
| API client | fetch | **orval** generating TanStack Query hooks from OpenAPI | Typed end to end |
| Realtime | Socket.IO | **Keep Socket.IO** + `@socket.io/redis-adapter` | Multi-instance fan-out, per-tenant rooms |
| Backend framework | Express 5 | **Fastify 5** + `fastify-type-provider-zod` + `@fastify/swagger` (alt: keep Express + `zod` + `zod-to-openapi`) | Faster, schema-first, OpenAPI for orval |
| Validation | none | **zod** in `packages/shared` | Single source for FE + BE |
| Database | MongoDB/Mongoose | **PostgreSQL 16 + TimescaleDB** via **Drizzle ORM** (`drizzle-kit` migrations) | Relational tenants/actions/audit, hypertables + continuous aggregates + retention for metrics/cost, Row-Level Security for tenancy |
| Cache / queue | none / node-cron | **Redis (Valkey) + BullMQ** (repeatable jobs per tenant, retries, DLQ) + **Bull Board** | Durable, distributed, approval timeouts |
| ML service | Flask + sklearn + Prophet | **FastAPI + pydantic v2 + uvicorn**; sklearn IsolationForest (keep), **statsforecast** (replace Prophet), **river** for online/streaming detection; model registry in object storage (GCS/S3) | Typed, async, lighter, streaming-friendly |
| Auth | none | **WorkOS** (SSO/SAML/SCIM for B2B) or **Clerk**; self-host alt: **Better Auth** | Orgs, SSO, invites |
| Authorization | none | **CASL** (`@casl/ability`) roles: viewer / approver / admin | Who may approve/rollback |
| Cloud access | GCP SDKs, one project | Provider adapter interface: `@google-cloud/*` + **`@google-cloud/bigquery`** (billing export), **AWS SDK v3** (CE, CUR via Athena, EC2, Lambda), **`@azure/arm-*`, `@azure/arm-costmanagement`** | Real billing, multi-cloud; customer access via Workload Identity Federation / IAM role assume |
| Notifications | Slack webhook, link buttons | **Slack Bolt (`@slack/bolt`)** interactive approve/reject; **MS Teams** via Bot Framework + Adaptive Cards; email via **Resend + react-email** | Objective 6 |
| Logging / tracing | console | **pino** + **OpenTelemetry** (`@opentelemetry/sdk-node`) → Grafana/Tempo or Datadog; **Sentry** FE+BE | |
| Security | cors | `@fastify/helmet`, `@fastify/rate-limit`, `@fastify/cors`, secrets in GCP Secret Manager, envs validated with **zod** (`@t3-oss/env-core`) | |
| Testing | none | **Vitest** (unit, FE+BE), **Testing Library**, **MSW** (FE mocks), **Playwright** (E2E), **testcontainers** (Postgres/Redis), **pytest** (ML) | |
| Lint/format | none | **Biome** (or ESLint 9 + Prettier), **Ruff** for Python, **lefthook** git hooks | |
| CI/CD | none | **GitHub Actions** → Docker images → **Cloud Run** (api, worker, ml) + Cloud SQL (Postgres/Timescale via Timescale Cloud or self-managed) + Memorystore; **Terraform** for infra | |

---

## 2. Backend plan — step by step with library per step

1. **Monorepo & shared package** — pnpm + Turborepo; `packages/shared` holds zod schemas (Resource, Anomaly, Action, Budget, Explanation), enums, cost math. Reuse logic from `server/src/intelligence/pricing.ts`, `forecaster.ts`, `decision-engine.ts`, `cost-classifier.ts` (pure functions → move as-is).
2. **API service (`apps/api`)** — Fastify 5, `fastify-type-provider-zod`, `@fastify/swagger` + `@fastify/swagger-ui`. Port routes from `server/src/routes/*` one-to-one (dashboard, costs, anomalies, actions, budgets, compliance, analytics, what-if, recommendations, simulation).
3. **Data layer** — Postgres + Timescale, Drizzle. Tables: `organizations`, `users`, `memberships`, `cloud_accounts`, `resources`, `metrics` (hypertable, 30-day retention policy), `cost_samples` (hypertable + hourly/daily continuous aggregates), `anomalies`, `actions` (append-only audit with before/after state for rollback), `budgets`, `policies` (protection rules), `notifications`. RLS on `org_id`. One-off migration script from Mongo using the `server/src/models/*` shapes.
4. **Auth & RBAC** — WorkOS (or Clerk) JWT verified via `jose`; CASL abilities; approver role required for `/actions/:id/approve|reject|rollback`.
5. **Collectors as jobs (`apps/worker`)** — BullMQ repeatable job per cloud account every 5 min: inventory → metrics → cost. Provider adapters (`gcp`, `aws`, `azure`) behind one interface; port `server/src/collectors/*`. Use BigQuery billing export when available, list-price estimate (`pricing.ts`) as fallback.
6. **Detection** — worker calls ML service over HTTP (`undici`); ML: FastAPI, IsolationForest per resource (keep approach from `ml-service/app.py`), `river` HalfSpaceTrees for streaming, statsforecast for baselines/forecast. Store model artifacts in GCS/S3. Add a seasonal-baseline z-score rule layer to cut false positives.
7. **Policy / guardrail engine** — fix the gap found earlier: before any action, evaluate `decision-engine.ts` rules + DB `policies` (protect `do-not-terminate`, `env=prod`, growing services). Irreversible actions (`delete_disk`) and prod always require approval; auto-execute only low-risk, reversible, high-confidence cases. Snapshot disk before delete (`@google-cloud/compute` snapshots) so even deletes are recoverable.
8. **Remediation** — BullMQ `actions` queue with idempotency keys and retries; port handlers from `server/src/optimizer/actions/*` and `rollback.ts`. Approval timeout job (auto-expire).
9. **Explanations** — keep template engine `server/src/notifications/explanation.ts`; optional LLM summary via **Anthropic SDK (`@anthropic-ai/sdk`, Claude model)** with the template as fallback.
10. **Notifications** — Slack Bolt app with interactive buttons hitting `/integrations/slack/interactions` (verify signing secret), Teams bot + Adaptive Cards, Resend email. Per-org routing rules.
11. **Realtime** — Socket.IO with Redis adapter, rooms per `org_id`, events: `anomaly.detected`, `action.pending`, `action.completed`, `pipeline.status`. Auth via JWT handshake.
12. **Metrics for success measures** — record detection latency, time-to-fix, auto-fix rate, false-positive feedback (user marks anomaly "not an issue") → `/api/analytics/kpis`.
13. **Observability & ops** — pino, OpenTelemetry, Sentry, Bull Board (admin-only), health/readiness endpoints.
14. **Testing** — Vitest unit for intelligence + policy engine; testcontainers integration for API + jobs; contract tests from OpenAPI; pytest for ML.
15. **Deploy** — Dockerfiles per app, Terraform (Cloud Run, Cloud SQL/Timescale, Memorystore, Secret Manager, Artifact Registry), GitHub Actions (lint → test → build → deploy, preview envs).

---

## 3. Frontend plan — step by step with library per step

1. **App shell** — Vite + React 19 + TS, TanStack Router (file-based routes via `@tanstack/router-plugin`), TanStack Query provider, `next-themes`, sonner, Sentry React.
2. **Design system** — Tailwind v4 `@theme` tokens (replace `client/src/index.css` glass tokens), shadcn/ui generated into `apps/web/src/components/ui` (Button, Card, Badge, Dialog, Sheet, DropdownMenu, Tabs, Tooltip, Select, Popover, Command, Table, Skeleton, Alert). Remove `LightPillar.tsx`/three.js, `@carbon/icons-react`, `@radix-ui/react-icons`.
3. **API layer** — orval generates typed hooks from the API's OpenAPI; replace `hooks/useCostData.ts` + `CostDataContext.tsx`. `useWebSocket.ts` becomes a socket hook that calls `queryClient.invalidateQueries` / `setQueryData` on events.
4. **Auth UI** — WorkOS/Clerk React SDK, org switcher, protected routes in router `beforeLoad`.
5. **Data display** — TanStack Table (+ Virtual) for Resources, Anomalies, Actions; Recharts for KPI sparklines, cost trend, allocation; ECharts for anomaly heatmap & zoomable metric timelines.
6. **Forms** — react-hook-form + zod (shared schemas) for budgets, policies, integrations, what-if simulator.
7. **Global UX** — cmdk command palette (⌘K: jump to resource, approve pending), URL-synced filters (TanStack Router search params), `nuqs`-style date-range picker using shadcn Calendar (`react-day-picker`).
8. **Quality** — Vitest + Testing Library + MSW, Playwright E2E, `@axe-core/playwright` accessibility checks, Storybook 8 for the component library (optional), Biome lint.

---

## 4. Frontend design — clean ops console

**Principles:** data first, calm by default, colour only for meaning, every number explains itself, actions are one click but never surprising.

**Tokens**
- Fonts: same pairing as the SmartHire project (`frontend/index.html`, `frontend/src/index.css`): **IBM Plex Sans** for UI and **IBM Plex Mono** for numbers, IDs, money, chart labels and table `.num` cells. Weights 400/500/600 only.
  - Load: self-host with **`@fontsource/ibm-plex-sans`** + **`@fontsource/ibm-plex-mono`** (no third-party request, works offline/CSP). SmartHire loads the same fonts from Google Fonts, which also works.
  - Tokens (in Tailwind v4 `@theme`, replacing Outfit/Fira Code in `client/src/index.css`): `--font-sans: 'IBM Plex Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;` and `--font-mono: 'IBM Plex Mono', ui-monospace, 'SF Mono', Menlo, Consolas, monospace;`
  - Type rules carried over from SmartHire: base size 13.5px (dense ops console), headings `letter-spacing: -0.011em`, mono with `font-variant-numeric: tabular-nums` and `font-feature-settings: 'zero' 1` (slashed zero), small uppercase mono labels at ~10.5px with `letter-spacing: 0.07em`.
- Neutral scale (zinc) surfaces; light and dark themes from the same tokens.
- Semantic colours only: `danger` (anomaly/over budget), `warning` (pending/at risk), `success` (savings/resolved), `info` (recommendation), `accent` (brand, primary buttons). Chart palette: 6 colour-blind-safe categorical colours.
- Spacing 4px grid; radius 6/8px; 1px borders instead of shadows/blur; density toggle (comfortable/compact).
- Motion: 150–200ms fades/slides only; respect `prefers-reduced-motion`.

**Layout**
- Collapsible left sidebar (icons + labels), grouped: *Overview* (Dashboard, Cost Analytics), *Detect & Act* (Anomalies, Actions/Approvals with pending badge), *Optimise* (Recommendations, What-If), *Govern* (Budgets, Compliance, Policies), *Settings* (Cloud accounts, Integrations, Team).
- Top bar: org switcher, cloud-account filter, global date range, pipeline health dot (from `PipelineHealthIndicator`), ⌘K, theme toggle, user menu.
- Detail views open in a right-side **Sheet** (pattern already in `ResourceDrawer.tsx`) so lists keep context.

**Key screens**
- **Dashboard:** KPI row (month-to-date spend, forecast vs budget, savings this month, open anomalies, compliance score) with sparklines; cost trend with forecast band; "Needs your attention" list (pending approvals, critical anomalies); recent actions feed.
- **Anomalies:** filterable table (severity, type, resource, cost impact, confidence, status) + timeline/heatmap tab; detail sheet with the plain-language explanation (what / why / action / impact / confidence), metric chart with anomaly window highlighted, "Not an issue" feedback button.
- **Actions & Approvals:** tabs Pending / History; each row shows the policy reason it needs approval, projected savings, reversibility badge; Approve/Reject with confirm dialog; Rollback on history items; full audit trail.
- **Cost Analytics:** breakdown by service / label / account (stacked area + treemap), forecast with confidence interval, top movers.
- **Recommendations & What-If:** ranked cards (savings, confidence, effort); what-if form with live before/after cost comparison.
- **Budgets / Compliance / Policies:** budget progress bars with burn-rate forecast; compliance score trend + failing-resource table; policy editor (protection tags, auto-fix rules per action type).
- **States:** skeletons (keep `SkeletonLoader` idea), empty states with next step ("Connect a cloud account"), inline error panels (keep `PanelErrorBoundary` pattern).
- **Accessibility & responsive:** WCAG AA contrast, keyboard everything, never colour-only (icons + text on severity); tables collapse to cards < 768px; approve flow works on mobile.

---

## 5. Rollout phases
1. Monorepo + shared zod + Postgres/Timescale + Drizzle schema + Mongo migration script.
2. Fastify API parity with existing routes + OpenAPI + orval client.
3. BullMQ worker (collectors, detection, remediation) + policy/guardrail engine.
4. Auth, orgs, RBAC.
5. Frontend rebuild on design system (screen by screen, starting with Dashboard and Approvals).
6. Slack Bolt / Teams interactive approvals, email.
7. FastAPI ML service + streaming detection.
8. AWS/Azure adapters, observability, Terraform, CI/CD.

## Critical files to reuse / port
> `client/` and `ml-service/` have since been removed; their files are in git history before the commit that removed them. `server/` is still in the repo.

- Pure logic: `server/src/intelligence/{pricing,forecaster,decision-engine,cost-classifier,recommendation-engine,workload-profiles}.ts`
- Explanations: `server/src/notifications/explanation.ts`
- Actions & rollback: `server/src/optimizer/actions/*`, `server/src/optimizer/engine.ts`
- Collectors: `server/src/collectors/*`
- ML: `ml-service/app.py`
- UI patterns: `client/src/components/{ResourceDrawer,PanelErrorBoundary,PipelineHealthIndicator,WhatIfSimulator}.tsx`

## Verification
- `pnpm turbo lint test build` green across workspaces; pytest green for ML.
- Integration: testcontainers Postgres+Redis — run a collector job on seeded data, assert anomaly → policy decision → action/pending approval → rollback.
- Guardrail tests: `env=prod` and `do-not-terminate` resources never auto-actioned; `delete_disk` always pending.
- E2E (Playwright): sign in, see dashboard KPIs, trigger simulator anomaly, approve from Approvals page, see realtime update and audit entry; axe checks pass in light and dark.
- Slack: approve from interactive message in a test workspace updates the action status.
