-- Custom migration: TimescaleDB time-series setup + Row-Level Security.
--
-- TimescaleDB is optional. On plain Postgres (or PGlite in tests) the
-- time-series tables stay ordinary tables and the worker prunes old metrics
-- itself. The same applies to the Apache-licensed build some hosts ship
-- (Neon): it has no retention policies or continuous aggregates. Continuous
-- aggregates are created WITH NO DATA because the migrator runs inside a
-- transaction; their refresh policies backfill them.

DO $$
DECLARE
  preinstalled boolean := EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'timescaledb');
BEGIN
  IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'timescaledb') THEN
    CREATE EXTENSION IF NOT EXISTS timescaledb;
  END IF;

  IF coalesce(current_setting('timescaledb.license', true), '') <> 'timescale' THEN
    IF NOT preinstalled THEN
      DROP EXTENSION IF EXISTS timescaledb;
    END IF;
    RAISE NOTICE 'timescaledb (community license) not available: metrics and cost_samples remain plain tables';
  ELSE
    PERFORM create_hypertable('metrics', by_range('time', INTERVAL '1 day'),
      if_not_exists => TRUE, migrate_data => TRUE);
    PERFORM create_hypertable('cost_samples', by_range('time', INTERVAL '7 days'),
      if_not_exists => TRUE, migrate_data => TRUE);

    -- Objective: keep 30 days of raw metrics (matches the old Mongo TTL index).
    PERFORM add_retention_policy('metrics', INTERVAL '30 days', if_not_exists => TRUE);

    EXECUTE $cagg$
      CREATE MATERIALIZED VIEW IF NOT EXISTS cost_hourly
      WITH (timescaledb.continuous) AS
      SELECT time_bucket(INTERVAL '1 hour', time) AS bucket,
             org_id, service, resource_id,
             sum(cost) AS cost,
             max(resource_count) AS resource_count
      FROM cost_samples
      GROUP BY bucket, org_id, service, resource_id
      WITH NO DATA
    $cagg$;
    PERFORM add_continuous_aggregate_policy('cost_hourly',
      start_offset => INTERVAL '3 days', end_offset => INTERVAL '1 hour',
      schedule_interval => INTERVAL '15 minutes', if_not_exists => TRUE);

    EXECUTE $cagg$
      CREATE MATERIALIZED VIEW IF NOT EXISTS cost_daily
      WITH (timescaledb.continuous) AS
      SELECT time_bucket(INTERVAL '1 day', time) AS bucket,
             org_id, service,
             sum(cost) AS cost
      FROM cost_samples
      GROUP BY bucket, org_id, service
      WITH NO DATA
    $cagg$;
    PERFORM add_continuous_aggregate_policy('cost_daily',
      start_offset => INTERVAL '35 days', end_offset => INTERVAL '1 day',
      schedule_interval => INTERVAL '1 hour', if_not_exists => TRUE);
  END IF;
END $$;
--> statement-breakpoint

-- Row-Level Security. Each tenant table only shows rows whose org_id matches
-- the transaction setting app.current_org_id (set by withOrg() in client.ts).
-- With the setting absent no rows are visible. Table owners bypass RLS, so the
-- API must connect as a separate, non-owner role (see packages/db/README.md).
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'cloud_accounts', 'resources', 'metrics', 'cost_samples', 'anomalies',
    'actions', 'action_events', 'budgets', 'policies',
    'notification_channels', 'simulation_events'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I
         USING (org_id = nullif(current_setting(''app.current_org_id'', true), '''')::uuid)
         WITH CHECK (org_id = nullif(current_setting(''app.current_org_id'', true), '''')::uuid)',
      t);
  END LOOP;
END $$;
