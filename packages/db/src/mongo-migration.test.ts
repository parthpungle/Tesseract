import { eq } from "drizzle-orm";
import { MongoClient, ObjectId } from "mongodb";
import { MongoMemoryServer } from "mongodb-memory-server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  legacyUuid,
  mapAction,
  mapAnomaly,
  mapResource,
  migrateFromMongo,
} from "./mongo-migration";
import {
  actionEvents,
  actions,
  anomalies,
  budgets,
  costSamples,
  metrics,
  policies,
  resources,
  simulationEvents,
} from "./schema";
import { createTestDb } from "./test-utils";

const ORG = "00000000-0000-4000-8000-000000000001";
const RES = "00000000-0000-4000-8000-000000000002";

describe("mappers", () => {
  it("legacyUuid is deterministic and v5-shaped", () => {
    const id = new ObjectId();
    expect(legacyUuid("actions", id)).toBe(legacyUuid("actions", id));
    expect(legacyUuid("actions", id)).not.toBe(legacyUuid("anomalies", id));
    expect(legacyUuid("actions", id)).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  it("mapResource rejects unknown resource types and stringifies tags", () => {
    expect(
      mapResource({ _id: new ObjectId(), resource_id: "x", resource_type: "fleet" }, ORG),
    ).toBe(null);
    const r = mapResource(
      {
        _id: new ObjectId(),
        resource_id: "vm-1",
        resource_type: "compute",
        tags: { env: "prod", replicas: 3, gone: null },
        hourly_cost: -1,
        workloadProfile: "bogus",
      },
      ORG,
    );
    expect(r?.tags).toEqual({ env: "prod", replicas: "3" });
    expect(r?.hourlyCost).toBe(0);
    expect(r?.workloadProfile).toBeNull();
  });

  it("mapAnomaly clamps score and converts explanation keys", () => {
    const a = mapAnomaly(
      {
        _id: new ObjectId(),
        anomaly_type: "idle_instance",
        severity: "nope",
        anomaly_score: 1.7,
        explanation: {
          headline: "Idle VM",
          what_happened: "CPU at 1%",
          why_it_matters: "$",
          what_we_did: "stopped",
          impact: "$20/mo",
          confidence_statement: "high",
          emoji: "x",
        },
      },
      ORG,
      RES,
    );
    expect(a?.score).toBe(1);
    expect(a?.severity).toBe("medium");
    expect(a?.explanation?.whatHappened).toBe("CPU at 1%");
  });

  it("mapAction marks disk deletes irreversible and only sets executedAt once run", () => {
    const at = new Date("2026-01-01T00:00:00Z");
    const del = mapAction(
      { _id: new ObjectId(), action_type: "delete_disk", status: "success", executed_at: at },
      ORG,
      RES,
      null,
    );
    expect(del?.reversible).toBe(false);
    expect(del?.executedAt).toEqual(at);
    const pending = mapAction(
      {
        _id: new ObjectId(),
        action_type: "stop_instance",
        status: "pending_approval",
        executed_at: at,
      },
      ORG,
      RES,
      null,
    );
    expect(pending?.reversible).toBe(true);
    expect(pending?.executedAt).toBeNull();
    expect(mapAction({ _id: new ObjectId(), action_type: "nuke" }, ORG, RES, null)).toBeNull();
  });
});

describe("migrateFromMongo (end to end)", () => {
  let mongod: MongoMemoryServer;
  let mongo: MongoClient;
  let pg: Awaited<ReturnType<typeof createTestDb>>;

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    mongo = new MongoClient(mongod.getUri());
    await mongo.connect();
    pg = await createTestDb();

    const m = mongo.db("cloudsnip");
    const t0 = new Date("2026-11-01T00:00:00Z");
    const anomalyId = new ObjectId();
    await m.collection("resources").insertMany([
      {
        resource_id: "vm-1",
        resource_type: "compute",
        name: "web",
        hourly_cost: 0.05,
        tags: { env: "dev" },
      },
      { resource_id: "fleet-x", resource_type: "fleet" },
    ]);
    await m.collection("metrics").insertMany(
      Array.from({ length: 25 }, (_, i) => ({
        time: new Date(t0.getTime() + i * 60_000),
        resource_id: "vm-1",
        resource_type: "compute",
        metric_name: "cpuutilization",
        value: i,
        unit: "Percent",
      })),
    );
    await m.collection("metrics").insertMany(
      [0, 1, 2].map((i) => ({
        time: new Date(t0.getTime() + i * 3_600_000),
        resource_id: "vm-1",
        resource_type: "compute",
        metric_name: "estimated_cost",
        value: 0.05,
      })),
    );
    await m.collection("costsummaries").insertMany([
      {
        time: t0,
        service: "Compute Engine",
        total_cost: 1.2,
        currency: "USD",
        resource_count: 1,
      },
    ]);
    await m.collection("anomalies").insertMany([
      {
        _id: anomalyId,
        resource_id: "vm-1",
        resource_type: "compute",
        anomaly_type: "idle_instance",
        severity: "high",
        anomaly_score: 0.8,
        resolved: true,
      },
      // resource never inventoried → placeholder resource
      {
        resource_id: "disk-9",
        resource_type: "disk",
        anomaly_type: "unused_volume",
        severity: "low",
        anomaly_score: 0.7,
        resolved: false,
      },
    ]);
    await m.collection("actions").insertMany([
      {
        anomaly_id: anomalyId,
        resource_id: "vm-1",
        resource_type: "compute",
        action_type: "stop_instance",
        status: "success",
        executed_at: t0,
        savings_monthly_projected: 36.5,
      },
      { resource_id: "vm-1", resource_type: "compute", action_type: "teleport", status: "success" },
    ]);
    await m.collection("budgets").insertOne({
      name: "All",
      resource_type: "all",
      monthly_limit: 100,
      alert_thresholds: [50, 80, 100],
      alerts_sent: [50],
    });
    await m.collection("simulationevents").insertOne({
      scenario: "idle_instance",
      resource_id: "vm-1",
      description: "demo",
      triggered_by: "manual",
    });
  }, 120_000);

  afterAll(async () => {
    await mongo?.close();
    await mongod?.stop();
    await pg?.close();
  });

  it("copies every collection and reports skips", async () => {
    const report = await migrateFromMongo(pg.db, mongo.db("cloudsnip"), {
      orgSlug: "acme",
      batchSize: 10,
    });
    expect(report.inserted).toMatchObject({
      resources: 1,
      placeholder_resources: 1,
      metrics: 25,
      cost_samples: 1,
      resource_cost_samples: 3,
      anomalies: 2,
      actions: 1,
      budgets: 1,
      simulation_events: 1,
      policies: 1,
    });
    expect(report.skipped).toEqual({ resources: 1, actions: 1 });

    const [action] = await pg.db.select().from(actions);
    const [linked] = await pg.db
      .select()
      .from(anomalies)
      .where(eq(anomalies.id, action!.anomalyId!));
    expect(linked?.anomalyType).toBe("idle_instance");
    expect(await pg.db.select().from(actionEvents)).toHaveLength(1);

    const [budget] = await pg.db.select().from(budgets);
    expect(budget?.resourceType).toBeNull();
    expect(budget?.alertsSent).toEqual([50]);

    const [policy] = await pg.db.select().from(policies);
    expect(policy?.autoApproveActions).toEqual(["label_resource"]);
  });

  it("is idempotent and copies only new time-series points on re-run", async () => {
    await mongo
      .db("cloudsnip")
      .collection("metrics")
      .insertOne({
        time: new Date("2026-12-01T00:00:00Z"),
        resource_id: "vm-1",
        resource_type: "compute",
        metric_name: "cpuutilization",
        value: 99,
      });
    const report = await migrateFromMongo(pg.db, mongo.db("cloudsnip"), { orgSlug: "acme" });
    expect(report.inserted.metrics).toBe(1);
    expect(report.inserted.anomalies).toBeUndefined();
    expect(report.inserted.actions).toBeUndefined();
    expect(report.inserted.policies).toBeUndefined();

    expect(await pg.db.select().from(metrics)).toHaveLength(26);
    expect(await pg.db.select().from(costSamples)).toHaveLength(4);
    expect(await pg.db.select().from(anomalies)).toHaveLength(2);
    expect(await pg.db.select().from(actions)).toHaveLength(1);
    expect(await pg.db.select().from(budgets)).toHaveLength(1);
    expect(await pg.db.select().from(simulationEvents)).toHaveLength(1);
    expect(await pg.db.select().from(resources)).toHaveLength(2);
  });
});
