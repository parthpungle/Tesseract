import type { CloudAdapter } from "@tesseract/cloud";
import {
  actionEvents,
  actions,
  anomalies,
  budgets,
  type Database,
  metrics,
  organizations,
  pipelineRuns,
  policies,
  resources,
  simulationEvents,
} from "@tesseract/db";
import { createTestDb } from "@tesseract/db/testing";
import { and, asc, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_PIPELINE_CONFIG, type PipelineConfig } from "./config";
import { MemoryPublisher } from "./events";
import { MlDetectRequest } from "./ml";
import { InMemoryQueue } from "./queue";
import { createPipeline, pipelineClient } from "./runtime";

const START = new Date("2026-06-01T12:00:00Z");
const MIN = 60_000;

let t: Awaited<ReturnType<typeof createTestDb>>;
let db: Database;
let now: Date;
let queue: InMemoryQueue;
let publisher: MemoryPublisher;
let orgId: string;

async function setup(
  config: Partial<PipelineConfig> = {},
  extra: { adapterFor?: () => CloudAdapter | null; fetch?: typeof fetch } = {},
) {
  queue = new InMemoryQueue({
    autoRun: false,
    now: () => now.getTime(),
    onError: process.env.DEBUG_JOBS ? (err, job) => console.error(job, err) : undefined,
  });
  publisher = new MemoryPublisher();
  const pipeline = createPipeline({
    db,
    queue,
    publisher,
    config: { ...DEFAULT_PIPELINE_CONFIG, ...config },
    now: () => now,
    ...extra,
  });
  await pipeline.start({ runNow: false });
  return pipeline;
}

async function cycle() {
  await queue.add("tick", {}, { jobId: `tick:${now.getTime()}` });
  await queue.drain();
}

const byName = async (name: string) => {
  const [r] = await db.select().from(resources).where(eq(resources.name, name));
  return r!;
};
const actionFor = async (name: string) => {
  const r = await byName(name);
  return db.select().from(actions).where(eq(actions.resourceId, r.id));
};
const events = (actionId: string) =>
  db
    .select({
      from: actionEvents.fromStatus,
      to: actionEvents.toStatus,
      actor: actionEvents.actorType,
    })
    .from(actionEvents)
    .where(eq(actionEvents.actionId, actionId))
    .orderBy(asc(actionEvents.at));

const permissivePolicy = () =>
  db.insert(policies).values({
    orgId,
    name: "Dev auto-fix",
    protectedTags: { env: "production" },
    autoApproveActions: ["stop_instance", "label_resource"],
    minAutoConfidence: 0.8,
  });

beforeEach(async () => {
  t = await createTestDb();
  db = t.db;
  now = new Date(START);
  const [org] = await db.insert(organizations).values({ name: "Acme", slug: "acme" }).returning();
  orgId = org!.id;
});

afterEach(async () => {
  await queue?.close();
  await t.close();
});

describe("pipeline end to end (demo cloud)", () => {
  it("collects, detects and applies guardrails to every finding", async () => {
    await setup();
    await permissivePolicy();
    await cycle();

    // Collection: demo fleet + metrics + cost samples, runs recorded.
    const fleet = await db.select().from(resources);
    expect(fleet).toHaveLength(8);
    const runs = await db.select().from(pipelineRuns);
    expect(new Set(runs.map((r) => `${r.kind}:${r.status}`))).toEqual(
      new Set([
        "collect:success",
        "detect:success",
        "plan:success",
        "budgets:success",
        "intelligence:success",
      ]),
    );

    // Idle dev VM: reversible, allowed, confident → executed automatically.
    const [stop] = await actionFor("batch-1");
    expect(stop).toMatchObject({
      actionType: "stop_instance",
      status: "success",
      reversible: true,
    });
    expect(stop!.savingsMonthlyProjected).toBeCloseTo(0.13402 * 730, 2);
    expect((await byName("batch-1")).status).toBe("STOPPED");
    expect((await events(stop!.id)).map((e) => e.to)).toEqual(["approved", "executing", "success"]);
    const [resolved] = await db.select().from(anomalies).where(eq(anomalies.id, stop!.anomalyId!));
    expect(resolved).toMatchObject({
      resolved: true,
      resolvedBy: "stop_instance",
      detectionSource: "rules",
    });
    expect(resolved!.observedAt!.getTime()).toBeLessThan(resolved!.detectedAt.getTime());

    // do-not-terminate VM: blocked, untouched.
    const [blocked] = await actionFor("legacy-1");
    expect(blocked).toMatchObject({ status: "rejected" });
    expect(blocked!.policyReason).toMatch(/do-not-terminate/);
    expect((await byName("legacy-1")).status).toBe("RUNNING");

    // Orphan disk: irreversible → always waits for a human, with an expiry job.
    const [del] = await actionFor("orphan-1");
    expect(del).toMatchObject({
      actionType: "delete_disk",
      status: "pending_approval",
      reversible: false,
    });
    expect(queue.waiting().map((j) => j.id)).toContain(`expire:${del!.id}`);

    // Production VM: busy, no anomaly, no action.
    expect(await actionFor("web-1")).toEqual([]);

    expect(publisher.ofType("action.completed")).toHaveLength(1);
    expect(publisher.ofType("action.pending").map((e) => e.data.actionId)).toEqual([del!.id]);
    expect(publisher.ofType("anomaly.detected").length).toBeGreaterThanOrEqual(3);
  });

  it("with no policy nothing destructive runs unattended", async () => {
    await setup();
    await cycle();
    const [stop] = await actionFor("batch-1");
    expect(stop).toMatchObject({ status: "pending_approval" });
    expect(stop!.policyReason).toMatch(/doesn't auto-approve stop_instance/);
    expect((await byName("batch-1")).status).toBe("RUNNING");
  });

  it("is idempotent across repeated cycles", async () => {
    await setup();
    await cycle();
    now = new Date(now.getTime() + 5 * MIN);
    await cycle();
    const all = await db.select().from(actions);
    const keys = all.map((a) => a.idempotencyKey);
    expect(new Set(keys).size).toBe(keys.length);
    // The second collect only adds the new 5-minute bucket.
    const batch = await byName("batch-1");
    const [row] = await db
      .select({ n: sql<number>`count(*)`.mapWith(Number) })
      .from(metrics)
      .where(and(eq(metrics.resourceId, batch.id), eq(metrics.metricName, "cpuutilization")));
    expect(row!.n).toBe(25);
  });

  it("snapshots a disk before deleting it once approved", async () => {
    const p = await setup();
    await cycle();
    const [del] = await actionFor("orphan-1");
    await db.update(actions).set({ status: "approved" }).where(eq(actions.id, del!.id));
    await pipelineClient(queue).execute(orgId, del!.id);
    await queue.drain();

    const [done] = await actionFor("orphan-1");
    expect(done!.status).toBe("success");
    expect(done!.stateBefore).toMatchObject({
      snapshot: { snapshotId: expect.stringMatching(/^orphan-1-snap-/) },
    });
    expect(await byName("orphan-1")).toMatchObject({ status: "DELETED", hourlyCost: 0 });
    expect(p.ctx.config.dryRun).toBe(false);
  });

  it("rolls back, and asks before repeating a rolled-back action", async () => {
    await setup();
    await permissivePolicy();
    await cycle();
    const [stop] = await actionFor("batch-1");
    await pipelineClient(queue).rollback(orgId, stop!.id, null);
    await queue.drain();

    expect((await actionFor("batch-1"))[0]!.status).toBe("rolled_back");
    expect(await byName("batch-1")).toMatchObject({ status: "RUNNING", hourlyCost: 0.13402 });
    expect((await events(stop!.id)).map((e) => e.to)).toEqual([
      "approved",
      "executing",
      "success",
      "executing",
      "rolled_back",
    ]);

    // Still idle next cycle → detected again, but the cool-off forces approval.
    now = new Date(now.getTime() + 5 * MIN);
    await cycle();
    const again = (await actionFor("batch-1")).find((a) => a.id !== stop!.id);
    expect(again).toMatchObject({ status: "pending_approval" });
    expect(again!.policyReason).toMatch(/rolled back/);
  });

  it("expires approvals nobody decided on", async () => {
    await setup({ approvalTtlMs: 60 * MIN });
    await cycle();
    const [del] = await actionFor("orphan-1");
    now = new Date(now.getTime() + 61 * MIN);
    await queue.drain();
    expect((await actionFor("orphan-1"))[0]!.status).toBe("expired");
    expect((await events(del!.id)).at(-1)).toMatchObject({
      from: "pending_approval",
      to: "expired",
      actor: "system",
    });
  });

  it("retries a failing action, then marks it failed", async () => {
    const failing: CloudAdapter = {
      provider: "gcp",
      mode: "live",
      listResources: async () => [],
      collectMetrics: async () => [],
      snapshotDisk: async () => {
        throw new Error("quota");
      },
      execute: async () => {
        throw new Error("permission denied");
      },
      rollback: async () => {
        throw new Error("nope");
      },
    };
    await setup();
    await cycle(); // demo adapter seeds and plans
    const [stop] = await actionFor("batch-1");
    await db.update(actions).set({ status: "approved" }).where(eq(actions.id, stop!.id));

    await setup({}, { adapterFor: () => failing });
    await pipelineClient(queue).execute(orgId, stop!.id);
    await queue.drain();
    const [failed] = await actionFor("batch-1");
    expect(failed).toMatchObject({
      status: "failed",
      details: expect.objectContaining({ error: "permission denied" }),
    });
    expect((await events(stop!.id)).map((e) => e.to)).toEqual([
      "pending_approval",
      "executing",
      "approved",
      "executing",
      "approved",
      "executing",
      "failed",
    ]);
    expect((await byName("batch-1")).status).toBe("RUNNING");
  });

  it("uses the ML service when it answers and carries on when it doesn't", async () => {
    let calls = 0;
    const detectors = { isolation_forest: 0.91, streaming: null, baseline_z: 6.2 };
    const ml: typeof fetch = async (url, init) => {
      calls++;
      expect(String(url)).toBe("http://ml.test/v1/detect");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer ml-token");
      const body = MlDetectRequest.parse(JSON.parse(String(init?.body)));
      const web = await byName("web-1");
      expect(body.org_id).toBe(orgId);
      expect(body.points.some((m) => m.resource_id === web.id)).toBe(true);
      return Response.json({
        anomalies: [
          {
            resource_id: web.id,
            anomaly_score: 0.91,
            anomaly_type: "traffic_spike",
            contributing_factors: ["ml"],
            latest_metrics: {},
            detectors,
          },
          {
            resource_id: "not-a-resource",
            anomaly_score: 0.99,
            anomaly_type: "cost_spike",
            contributing_factors: [],
            latest_metrics: {},
            detectors,
          },
        ],
        model_info: {
          resources_analyzed: 2,
          models_trained: 0,
          models_reused: 2,
          skipped: 0,
          duration_ms: 3,
        },
      });
    };
    await setup({ mlServiceUrl: "http://ml.test", mlServiceToken: "ml-token" }, { fetch: ml });
    await cycle();
    expect(calls).toBe(1);
    const web = await byName("web-1");
    const [a] = await db.select().from(anomalies).where(eq(anomalies.resourceId, web.id));
    expect(a).toMatchObject({ anomalyType: "traffic_spike", detectionSource: "ml" });
    // Labelling a production VM still needs approval.
    expect((await actionFor("web-1"))[0]).toMatchObject({
      actionType: "label_resource",
      status: "pending_approval",
    });

    await setup(
      { mlServiceUrl: "http://ml.test" },
      {
        fetch: async () => {
          throw new Error("ECONNREFUSED");
        },
      },
    );
    now = new Date(now.getTime() + 5 * MIN);
    await cycle();
    const [detectRun] = await db
      .select()
      .from(pipelineRuns)
      .where(eq(pipelineRuns.kind, "detect"))
      .orderBy(sql`${pipelineRuns.startedAt} desc`)
      .limit(1);
    expect(detectRun).toMatchObject({
      status: "success",
      stats: expect.objectContaining({ mlOnline: 0 }),
    });
  });

  it("simulates a runaway function end to end", async () => {
    await setup();
    await cycle();
    await pipelineClient(queue).simulate(orgId, "runaway_function");
    await queue.drain();
    const [ev] = await db.select().from(simulationEvents);
    expect(ev).toMatchObject({
      scenario: "runaway_function",
      resourceName: "thumbnailer",
      triggeredBy: "manual",
    });
    const [cap] = await actionFor("thumbnailer");
    expect(cap).toMatchObject({ actionType: "cap_instances", status: "pending_approval" });
  });

  it("dry run records decisions without changing anything", async () => {
    await setup({ dryRun: true });
    await permissivePolicy();
    await cycle();
    const [stop] = await actionFor("batch-1");
    expect(stop).toMatchObject({ status: "dry_run", dryRun: true });
    expect((await byName("batch-1")).status).toBe("RUNNING");
  });

  it("raises each budget threshold once per month", async () => {
    await setup();
    await db
      .insert(budgets)
      .values({ orgId, name: "Compute", resourceType: "compute", monthlyLimit: 100 });
    await cycle();
    now = new Date(now.getTime() + 5 * MIN);
    await cycle();
    const alerts = publisher.ofType("budget.alert");
    // 4 running demo VMs ≈ $319/mo against $100: 50/80/100% once each.
    expect(alerts.map((a) => a.data.threshold)).toEqual([50, 80, 100]);
    const [b] = await db
      .select()
      .from(budgets)
      .where(and(eq(budgets.orgId, orgId)));
    expect(b!.alertsSent).toEqual([50, 80, 100]);
  });
});
