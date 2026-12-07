# @tesseract/db

Postgres schema (Drizzle ORM), migrations and the one-off MongoDB → Postgres migration for Tesseract. Phase 1 of [docs/STACK_PLAN.md](../../docs/STACK_PLAN.md).

## Layout

| Path | What |
|---|---|
| `src/schema.ts` | Tables, enums (enum values come from `@tesseract/shared`) |
| `src/client.ts` | `createDb()` (postgres.js) and `withOrg()` for tenant-scoped transactions |
| `drizzle/0000_init.sql` | Generated from the schema |
| `drizzle/0001_timescale_rls.sql` | Hand-written: TimescaleDB hypertables, 30-day metric retention, `cost_hourly` / `cost_daily` continuous aggregates, Row-Level Security |
| `src/mongo-migration.ts` | Legacy Mongo → Postgres copy (re-runnable) |

## Setup

```powershell
corepack enable pnpm      # once; or: npm i -g pnpm@12
pnpm install
copy packages\db\.env.example packages\db\.env   # set DATABASE_URL, MONGODB_URI
```

Postgres 16+ is required. TimescaleDB is optional: without it the time-series tables stay plain tables (the worker will prune old metrics in phase 3). The easiest local option is the `timescale/timescaledb-ha:pg16` Docker image or a Timescale Cloud database.

```powershell
pnpm db:migrate                                   # apply drizzle/*.sql
pnpm db:migrate-from-mongo -- --org-slug acme --org-name "Acme"
```

## Tenancy and RLS

Every tenant table has `org_id` and a `tenant_isolation` policy that matches it against `app.current_org_id`. Use `withOrg(db, orgId, tx => ...)`, which sets that value for one transaction only.

Table owners bypass RLS. Run migrations as the owner, but have the API connect as a separate role:

```sql
CREATE ROLE tesseract_app LOGIN PASSWORD '...';
GRANT USAGE ON SCHEMA public TO tesseract_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO tesseract_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO tesseract_app;
```

Or, once the role exists, run `pnpm --filter @tesseract/db db:grant-app-role` with the owner's `DATABASE_URL` (and `APP_DB_ROLE` if the role isn't `tesseract_app`). It grants the same, plus sequences, and refuses a role that would bypass RLS (superuser or `BYPASSRLS`). It is idempotent; the Terraform migrate job runs it after every migration.

## Changing the schema

Edit `src/schema.ts`, then `pnpm db:generate`. If you add a tenant table, add it to `TENANT_TABLES` and to the RLS loop in a new custom migration (`pnpm --filter @tesseract/db exec drizzle-kit generate --custom`); `schema.test.ts` fails if the two disagree.

## Mongo migration behaviour

- Deterministic UUIDs from Mongo `_id`, so re-runs don't duplicate anomalies, actions, budgets or simulation events. Resources upsert on `(org_id, external_id)`.
- Metrics and cost samples copy only points newer than the latest already in Postgres.
- Resources referenced by anomalies/actions/metrics but never inventoried get a placeholder row (`status = 'unknown'`). Documents with unknown types (e.g. `resource_type: "fleet"`) are skipped and counted in the report.
- Budgets with `resource_type: "all"` become `NULL` (all types).
- A default guardrail policy is created per org: `do-not-terminate=true` and `env=production` are protected, only `label_resource` may run without approval, minimum confidence 0.9.

## Tests

`pnpm --filter @tesseract/db test` runs against in-memory Postgres (PGlite, no TimescaleDB) and an in-memory MongoDB (`mongodb-memory-server`).
