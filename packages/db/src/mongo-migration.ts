/**
 * One-off migration from the legacy MongoDB database (server/src/models/*)
 * into the Postgres schema, for a single organization.
 *
 * Safe to re-run:
 *  - Rows with a Mongo _id get a deterministic UUID derived from it and are
 *    inserted with ON CONFLICT DO NOTHING.
 *  - Resources upsert on (org_id, external_id).
 *  - Time series (metrics, cost samples) only copy points newer than the
 *    latest point already in Postgres for that org.
 */
import { createHash } from "node:crypto";
import {
  ActionStatus,
  ActionType,
  AnomalyType,
  CostClassification,
  REVERSIBLE_ACTIONS,
  ResourceType,
  Severity,
  SimulationTrigger,
  WorkloadProfile,
} from "@tesseract/shared";
import { and, eq, isNotNull, isNull, max } from "drizzle-orm";
import type { Db as MongoDb, ObjectId } from "mongodb";
import type { Database } from "./client";
import {
  actionEvents,
  actions,
  anomalies,
  budgets,
  costSamples,
  metrics,
  organizations,
  policies,
  resources,
  simulationEvents,
} from "./schema";

// ─── Helpers ──────────────────────────────────────────────────────────────────

// Kept from the project's former name, CloudSnip: ids derive from it, so
// changing it would duplicate rows when re-run on already-migrated data.
const NAMESPACE = "cloudsnip-mongo-migration";

/** Legacy metric name holding a resource's hourly cost estimate. */
const COST_METRIC = "estimated_cost";

/** Same service names the legacy billing collector used. */
const SERVICE_NAMES: Record<string, string> = {
  compute: "Compute Engine",
  cloud_function: "Cloud Functions",
  gcs: "Cloud Storage",
  disk: "Persistent Disk",
  cloud_sql: "Cloud SQL",
};

/** Deterministic RFC 4122 v5-style UUID for a legacy Mongo document. */
export function legacyUuid(collection: string, id: ObjectId | string): string {
  const h = createHash("sha1")
    .update(`${NAMESPACE}:${collection}:${String(id)}`)
    .digest();
  h[6] = (h[6]! & 0x0f) | 0x50;
  h[8] = (h[8]! & 0x3f) | 0x80;
  const hex = h.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function oneOf<T extends string>(values: readonly T[], v: unknown): T | null {
  return typeof v === "string" && (values as readonly string[]).includes(v) ? (v as T) : null;
}

function toStringRecord(v: unknown): Record<string, string> {
  if (!v || typeof v !== "object") return {};
  return Object.fromEntries(
    Object.entries(v as Record<string, unknown>)
      .filter(([, val]) => val !== null && val !== undefined)
      .map(([k, val]) => [k, String(val)]),
  );
}

function toNumberRecord(v: unknown): Record<string, number> {
  if (!v || typeof v !== "object") return {};
  return Object.fromEntries(
    Object.entries(v as Record<string, unknown>).filter(
      (e): e is [string, number] => typeof e[1] === "number" && Number.isFinite(e[1]),
    ),
  );
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const date = (v: unknown): Date | null => (v instanceof Date ? v : null);
const clamp01 = (n: number) => Math.min(1, Math.max(0, n));

// ─── Pure document mappers (unit-tested) ──────────────────────────────────────

type MongoDoc = Record<string, unknown> & { _id: ObjectId };

export function mapExplanation(v: unknown) {
  if (!v || typeof v !== "object") return null;
  const e = v as Record<string, unknown>;
  const s = (k: string) => (typeof e[k] === "string" ? (e[k] as string) : "");
  if (!s("headline")) return null;
  return {
    headline: s("headline"),
    whatHappened: s("what_happened"),
    whyItMatters: s("why_it_matters"),
    whatWeDid: s("what_we_did"),
    impact: s("impact"),
    confidenceStatement: s("confidence_statement"),
  };
}

export function mapResource(doc: MongoDoc, orgId: string) {
  const resourceType = oneOf(ResourceType.options, doc.resource_type);
  const externalId = typeof doc.resource_id === "string" ? doc.resource_id : null;
  if (!resourceType || !externalId) return null;
  return {
    orgId,
    externalId,
    resourceType,
    name: typeof doc.name === "string" ? doc.name : null,
    status: typeof doc.status === "string" ? doc.status : null,
    region: typeof doc.region === "string" ? doc.region : null,
    tags: toStringRecord(doc.tags),
    hourlyCost: Math.max(0, num(doc.hourly_cost) ?? 0),
    instanceType: typeof doc.instanceType === "string" ? doc.instanceType : null,
    workloadProfile: oneOf(WorkloadProfile.options, doc.workloadProfile),
    classification: oneOf(CostClassification.options, doc.classification),
    predictedUsage:
      doc.predictedUsage && typeof doc.predictedUsage === "object"
        ? (doc.predictedUsage as Record<string, never>)
        : null,
    costContribution: num(doc.costContribution),
    efficiencyScore: num(doc.efficiencyScore),
    metadata:
      doc.metadata && typeof doc.metadata === "object"
        ? (doc.metadata as Record<string, unknown>)
        : {},
    firstSeen: date(doc.first_seen) ?? new Date(),
    lastSeen: date(doc.last_seen) ?? new Date(),
  };
}

export function mapAnomaly(doc: MongoDoc, orgId: string, resourceId: string) {
  const anomalyType = oneOf(AnomalyType.options, doc.anomaly_type);
  if (!anomalyType) return null;
  return {
    id: legacyUuid("anomalies", doc._id),
    orgId,
    resourceId,
    anomalyType,
    severity: oneOf(Severity.options, doc.severity) ?? "medium",
    score: clamp01(num(doc.anomaly_score) ?? 0),
    metricSnapshot: toNumberRecord(doc.metric_snapshot),
    description: typeof doc.description === "string" ? doc.description : null,
    explanation: mapExplanation(doc.explanation),
    detectedAt: date(doc.detected_at) ?? new Date(),
    detectionSource: "legacy" as const,
    resolved: doc.resolved === true,
    resolvedAt: date(doc.resolved_at),
    resolvedBy: typeof doc.resolved_by === "string" ? doc.resolved_by : null,
  };
}

const EXECUTED_STATUSES = new Set(["success", "failed", "rolled_back", "dry_run"]);

export function mapAction(
  doc: MongoDoc,
  orgId: string,
  resourceId: string,
  anomalyId: string | null,
) {
  const actionType = oneOf(ActionType.options, doc.action_type);
  const status = oneOf(ActionStatus.options, doc.status ?? "pending");
  if (!actionType || !status) return null;
  const at = date(doc.executed_at) ?? new Date();
  const details =
    doc.details && typeof doc.details === "object" ? (doc.details as Record<string, unknown>) : {};
  return {
    id: legacyUuid("actions", doc._id),
    orgId,
    anomalyId,
    resourceId,
    actionType,
    status,
    policyReason: "Migrated from legacy Tesseract (severity-based approval)",
    reversible: REVERSIBLE_ACTIONS.has(actionType),
    costBeforeHourly: num(doc.cost_before_hourly),
    costAfterHourly: num(doc.cost_after_hourly),
    savingsHourly: num(doc.savings_hourly),
    savingsMonthlyProjected: num(doc.savings_monthly_projected),
    stateBefore: null,
    details,
    dryRun: doc.dry_run === true,
    // Legacy "executed_at" is set when the record is written, even for pending approvals.
    requestedAt: at,
    executedAt: EXECUTED_STATUSES.has(status) ? at : null,
  };
}

// ─── Runner ───────────────────────────────────────────────────────────────────

export interface MigrationOptions {
  orgSlug: string;
  orgName?: string;
  batchSize?: number;
  log?: (msg: string) => void;
}

export interface MigrationReport {
  orgId: string;
  inserted: Record<string, number>;
  skipped: Record<string, number>;
}

export async function migrateFromMongo(
  db: Database,
  mongo: MongoDb,
  opts: MigrationOptions,
): Promise<MigrationReport> {
  const batchSize = opts.batchSize ?? 1000;
  const log = opts.log ?? (() => {});
  const inserted: Record<string, number> = {};
  const skipped: Record<string, number> = {};
  const bump = (m: Record<string, number>, k: string, n = 1) => {
    m[k] = (m[k] ?? 0) + n;
  };

  // Organization
  await db
    .insert(organizations)
    .values({ name: opts.orgName ?? opts.orgSlug, slug: opts.orgSlug })
    .onConflictDoNothing({ target: organizations.slug });
  const [org] = await db
    .select({ id: organizations.id })
    .from(organizations)
    .where(eq(organizations.slug, opts.orgSlug));
  if (!org) throw new Error(`Could not create organization ${opts.orgSlug}`);
  const orgId = org.id;
  log(`[migrate] organization ${opts.orgSlug} = ${orgId}`);

  // Resources: externalId → uuid
  const resourceIds = new Map<string, string>();
  const upsertResource = async (row: NonNullable<ReturnType<typeof mapResource>>) => {
    const { orgId: _o, externalId: _e, firstSeen: _f, ...updatable } = row;
    const [r] = await db
      .insert(resources)
      .values(row)
      .onConflictDoUpdate({ target: [resources.orgId, resources.externalId], set: updatable })
      .returning({ id: resources.id });
    resourceIds.set(row.externalId, r!.id);
    return r!.id;
  };

  for await (const doc of mongo.collection<MongoDoc>("resources").find()) {
    const row = mapResource(doc, orgId);
    if (!row) {
      bump(skipped, "resources");
      continue;
    }
    await upsertResource(row);
    bump(inserted, "resources");
  }

  /** Resolve a legacy resource id, creating a placeholder row if it was never inventoried. */
  const resolveResource = async (externalId: unknown, type: unknown): Promise<string | null> => {
    if (typeof externalId !== "string") return null;
    const known = resourceIds.get(externalId);
    if (known) return known;
    const row = mapResource(
      { _id: null as never, resource_id: externalId, resource_type: type, status: "unknown" },
      orgId,
    );
    if (!row) return null;
    const created = await upsertResource(row);
    bump(inserted, "placeholder_resources");
    return created;
  };

  // Metrics (incremental)
  const [{ latest: latestMetric } = { latest: null }] = await db
    .select({ latest: max(metrics.time) })
    .from(metrics)
    .where(eq(metrics.orgId, orgId));
  let metricBatch: (typeof metrics.$inferInsert)[] = [];
  const flushMetrics = async () => {
    if (metricBatch.length === 0) return;
    await db.insert(metrics).values(metricBatch);
    bump(inserted, "metrics", metricBatch.length);
    metricBatch = [];
  };
  // Legacy per-resource cost lived in metrics as "estimated_cost"; it goes to cost_samples below.
  const metricFilter = {
    metric_name: { $ne: COST_METRIC },
    ...(latestMetric ? { time: { $gt: latestMetric } } : {}),
  };
  for await (const doc of mongo
    .collection<MongoDoc>("metrics")
    .find(metricFilter)
    .sort({ time: 1 })) {
    const resourceId = await resolveResource(doc.resource_id, doc.resource_type);
    const value = num(doc.value);
    if (!resourceId || value === null || !date(doc.time) || typeof doc.metric_name !== "string") {
      bump(skipped, "metrics");
      continue;
    }
    metricBatch.push({
      time: doc.time as Date,
      orgId,
      resourceId,
      metricName: doc.metric_name,
      value,
      unit: typeof doc.unit === "string" ? doc.unit : null,
    });
    if (metricBatch.length >= batchSize) await flushMetrics();
  }
  await flushMetrics();

  // Cost samples (incremental). Two kinds share the table:
  //  - service rollups (resource_id NULL) from the legacy costsummaries collection
  //  - per-resource hourly cost (resource_id set) from legacy "estimated_cost" metrics
  const latestCostWhere = async (perResource: boolean) => {
    const [row] = await db
      .select({ latest: max(costSamples.time) })
      .from(costSamples)
      .where(
        and(
          eq(costSamples.orgId, orgId),
          perResource ? isNotNull(costSamples.resourceId) : isNull(costSamples.resourceId),
        ),
      );
    return row?.latest ?? null;
  };
  const latestServiceCost = await latestCostWhere(false);
  const latestResourceCost = await latestCostWhere(true);

  let costBatch: (typeof costSamples.$inferInsert)[] = [];
  let costBatchKey = "cost_samples";
  const flushCosts = async () => {
    if (costBatch.length === 0) return;
    await db.insert(costSamples).values(costBatch);
    bump(inserted, costBatchKey, costBatch.length);
    costBatch = [];
  };

  for await (const doc of mongo
    .collection<MongoDoc>("metrics")
    .find({
      metric_name: COST_METRIC,
      ...(latestResourceCost ? { time: { $gt: latestResourceCost } } : {}),
    })
    .sort({ time: 1 })) {
    costBatchKey = "resource_cost_samples";
    const resourceId = await resolveResource(doc.resource_id, doc.resource_type);
    const cost = num(doc.value);
    if (!resourceId || cost === null || !date(doc.time)) {
      bump(skipped, "resource_cost_samples");
      continue;
    }
    costBatch.push({
      time: doc.time as Date,
      orgId,
      service: SERVICE_NAMES[String(doc.resource_type)] ?? String(doc.resource_type),
      resourceId,
      cost,
      currency: "USD",
      resourceCount: 1,
    });
    if (costBatch.length >= batchSize) await flushCosts();
  }
  await flushCosts();

  costBatchKey = "cost_samples";
  const costFilter = latestServiceCost ? { time: { $gt: latestServiceCost } } : {};
  for await (const doc of mongo
    .collection<MongoDoc>("costsummaries")
    .find(costFilter)
    .sort({ time: 1 })) {
    const cost = num(doc.total_cost);
    if (cost === null || !date(doc.time) || typeof doc.service !== "string") {
      bump(skipped, "cost_samples");
      continue;
    }
    costBatch.push({
      time: doc.time as Date,
      orgId,
      service: doc.service,
      cost,
      currency: typeof doc.currency === "string" ? doc.currency : "USD",
      resourceCount: Math.max(0, Math.trunc(num(doc.resource_count) ?? 0)),
    });
    if (costBatch.length >= batchSize) await flushCosts();
  }
  await flushCosts();

  // Anomalies
  const anomalyIds = new Set<string>();
  for await (const doc of mongo.collection<MongoDoc>("anomalies").find()) {
    const resourceId = await resolveResource(doc.resource_id, doc.resource_type);
    const row = resourceId ? mapAnomaly(doc, orgId, resourceId) : null;
    if (!row) {
      bump(skipped, "anomalies");
      continue;
    }
    const res = await db
      .insert(anomalies)
      .values(row)
      .onConflictDoNothing()
      .returning({ id: anomalies.id });
    anomalyIds.add(row.id);
    if (res.length) bump(inserted, "anomalies");
  }

  // Actions + one audit event each
  for await (const doc of mongo.collection<MongoDoc>("actions").find()) {
    const resourceId = await resolveResource(doc.resource_id, doc.resource_type);
    const legacyAnomaly = doc.anomaly_id
      ? legacyUuid("anomalies", doc.anomaly_id as ObjectId)
      : null;
    const anomalyId = legacyAnomaly && anomalyIds.has(legacyAnomaly) ? legacyAnomaly : null;
    const row = resourceId ? mapAction(doc, orgId, resourceId, anomalyId) : null;
    if (!row) {
      bump(skipped, "actions");
      continue;
    }
    const res = await db
      .insert(actions)
      .values(row)
      .onConflictDoNothing()
      .returning({ id: actions.id });
    if (res.length) {
      bump(inserted, "actions");
      await db.insert(actionEvents).values({
        orgId,
        actionId: row.id,
        at: row.requestedAt,
        fromStatus: null,
        toStatus: row.status,
        actorType: "system",
        note: "Imported from MongoDB",
      });
    }
  }

  // Budgets
  for await (const doc of mongo.collection<MongoDoc>("budgets").find()) {
    const limit = num(doc.monthly_limit);
    if (typeof doc.name !== "string" || limit === null || limit <= 0) {
      bump(skipped, "budgets");
      continue;
    }
    const ints = (v: unknown) =>
      Array.isArray(v) ? v.filter((x): x is number => Number.isInteger(x)) : [];
    const res = await db
      .insert(budgets)
      .values({
        id: legacyUuid("budgets", doc._id),
        orgId,
        name: doc.name,
        resourceType: oneOf(ResourceType.options, doc.resource_type), // "all" → null
        monthlyLimit: limit,
        alertThresholds: ints(doc.alert_thresholds).length
          ? ints(doc.alert_thresholds)
          : [50, 80, 100],
        currentSpend: num(doc.current_spend) ?? 0,
        alertsSent: ints(doc.alerts_sent),
        lastChecked: date(doc.last_checked),
        createdAt: date(doc.created_at) ?? new Date(),
      })
      .onConflictDoNothing()
      .returning({ id: budgets.id });
    if (res.length) bump(inserted, "budgets");
  }

  // Simulation events
  for await (const doc of mongo.collection<MongoDoc>("simulationevents").find()) {
    if (typeof doc.scenario !== "string" || typeof doc.resource_id !== "string") {
      bump(skipped, "simulation_events");
      continue;
    }
    const res = await db
      .insert(simulationEvents)
      .values({
        id: legacyUuid("simulationevents", doc._id),
        orgId,
        scenario: doc.scenario,
        resourceExternalId: doc.resource_id,
        resourceName: typeof doc.resource_name === "string" ? doc.resource_name : null,
        injectedPoints: Math.max(0, Math.trunc(num(doc.injected_points) ?? 0)),
        cloudActionTaken: doc.gcp_action_taken === true,
        description: typeof doc.description === "string" ? doc.description : doc.scenario,
        triggeredBy: oneOf(SimulationTrigger.options, doc.triggered_by) ?? "auto",
        triggeredAt: date(doc.triggered_at) ?? new Date(),
      })
      .onConflictDoNothing()
      .returning({ id: simulationEvents.id });
    if (res.length) bump(inserted, "simulation_events");
  }

  // Default guardrail policy (fixes the legacy "high severity auto-executes" gap):
  // protect do-not-terminate and production resources, auto-run only labelling.
  const existingPolicy = await db
    .select({ id: policies.id })
    .from(policies)
    .where(eq(policies.orgId, orgId))
    .limit(1);
  if (existingPolicy.length === 0) {
    await db.insert(policies).values({
      orgId,
      name: "Default guardrails",
      protectedTags: { "do-not-terminate": "true", env: "production" },
      autoApproveActions: ["label_resource"],
      minAutoConfidence: 0.9,
    });
    bump(inserted, "policies");
  }

  log(`[migrate] inserted ${JSON.stringify(inserted)} skipped ${JSON.stringify(skipped)}`);
  return { orgId, inserted, skipped };
}
