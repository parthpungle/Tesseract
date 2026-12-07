import {
  actions,
  anomalies,
  costSamples,
  type Database,
  memberships,
  metrics,
  organizations,
  resources,
  simulationEvents,
  users,
} from "@tesseract/db";
import { createTestDb } from "@tesseract/db/testing";
import type { MemberRole } from "@tesseract/shared";
import { type AppDeps, buildApp } from "../src/app";
import { signDevToken } from "../src/auth/tokens";
import { type Config, loadConfig } from "../src/config";

export const testConfig = (env: Record<string, string> = {}) =>
  loadConfig({
    NODE_ENV: "test",
    API_DOCS: "false",
    ML_SERVICE_URL: "http://127.0.0.1:9",
    WORKER_MODE: "off",
    ...env,
  });

/** Dev-mode bearer token for an email (the user is created on first use if missing). */
export const tokenFor = (email: string, config: Config = testConfig()) =>
  signDevToken(config.DEV_AUTH_SECRET, { email });

/** A user who signs in with a dev token, with the given memberships. */
export async function createUser(
  db: Database,
  email: string,
  roles: { orgId: string; role: MemberRole }[] = [],
) {
  const [user] = await db
    .insert(users)
    .values({ email, authSubject: `dev|${email}`, name: email.split("@")[0] })
    .returning();
  if (roles.length) {
    await db.insert(memberships).values(roles.map((r) => ({ ...r, userId: user!.id })));
  }
  return { id: user!.id, email, token: await tokenFor(email) };
}

/** Seeded database and app. `deps` adds jobs, notification services, etc. */
export async function setup(deps: Partial<Omit<AppDeps, "db">> = {}) {
  const t = await createTestDb();
  const fixtures = await seed(t.db);
  const { orgA, orgB } = fixtures;
  const people = {
    /** Admin of both organizations. */
    owner: await createUser(t.db, "owner@test.dev", [
      { orgId: orgA, role: "admin" },
      { orgId: orgB, role: "admin" },
    ]),
    approver: await createUser(t.db, "approver@test.dev", [{ orgId: orgA, role: "approver" }]),
    viewer: await createUser(t.db, "viewer@test.dev", [{ orgId: orgA, role: "viewer" }]),
  };
  const app = await buildApp({ db: t.db, config: testConfig(), logger: false, ...deps });
  await app.ready();
  return {
    app,
    db: t.db,
    users: people,
    ...fixtures,
    close: async () => {
      await app.close();
      await t.close();
    },
  };
}

const HOUR = 3_600_000;

async function seed(db: Database) {
  const [orgA] = await db.insert(organizations).values({ name: "A", slug: "a" }).returning();
  const [orgB] = await db.insert(organizations).values({ name: "B", slug: "b" }).returning();
  const a = orgA!.id;
  const b = orgB!.id;

  const [vm, idleVm, disk, bucket] = await db
    .insert(resources)
    .values([
      {
        orgId: a,
        externalId: "vm-web",
        resourceType: "compute",
        name: "web",
        status: "RUNNING",
        region: "us-central1",
        hourlyCost: 0.19,
        instanceType: "n1-standard-4",
        tags: { env: "prod", team: "web" },
        classification: "EFFICIENT",
        workloadProfile: "stable",
      },
      {
        orgId: a,
        externalId: "vm-idle",
        resourceType: "compute",
        name: "idle",
        status: "RUNNING",
        region: "us-central1",
        hourlyCost: 0.19,
        metadata: { machineType: "n1-standard-4", labels: { env: "dev" } },
        classification: "CRITICAL_WASTE",
        workloadProfile: "idle",
        costContribution: 0.4,
        efficiencyScore: 0.02,
      },
      {
        orgId: a,
        externalId: "disk-orphan",
        resourceType: "disk",
        name: "orphan",
        status: "unattached",
        region: "asia-south1",
        hourlyCost: 0.01,
        metadata: { sizeGb: 100, diskType: "pd-standard" },
      },
      {
        orgId: a,
        externalId: "bucket-public",
        resourceType: "gcs",
        name: "public",
        status: "active",
        hourlyCost: 0.002,
        tags: { env: "prod", team: "data" },
        metadata: { publicAccessPrevention: "inherited" },
      },
    ])
    .returning();
  const [otherVm] = await db
    .insert(resources)
    .values({
      orgId: b,
      externalId: "vm-b",
      resourceType: "compute",
      status: "RUNNING",
      hourlyCost: 5,
    })
    .returning();

  const now = Date.now();
  // 24h of CPU: web busy, idle near zero. Per-resource cost every 30 min.
  const metricRows = [];
  const costRows = [];
  for (let i = 0; i < 48; i++) {
    const time = new Date(now - i * 30 * 60_000);
    metricRows.push(
      { time, orgId: a, resourceId: vm!.id, metricName: "cpuutilization", value: 55 + (i % 5) },
      { time, orgId: a, resourceId: idleVm!.id, metricName: "cpuutilization", value: 1 },
    );
    costRows.push(
      { time, orgId: a, resourceId: vm!.id, service: "Compute Engine", cost: 0.19 },
      { time, orgId: a, resourceId: idleVm!.id, service: "Compute Engine", cost: 0.19 },
    );
  }
  costRows.push(
    {
      time: new Date(now - 2 * HOUR),
      orgId: a,
      service: "Compute Engine",
      cost: 9,
      resourceCount: 2,
    },
    {
      time: new Date(now - 26 * HOUR),
      orgId: a,
      service: "Persistent Disk",
      cost: 0.3,
      resourceCount: 1,
    },
    {
      time: new Date(now - 2 * HOUR),
      orgId: b,
      service: "Compute Engine",
      cost: 999,
      resourceCount: 1,
    },
  );
  await db.insert(metrics).values(metricRows);
  await db.insert(costSamples).values(costRows);

  const [idleAnomaly, diskAnomaly] = await db
    .insert(anomalies)
    .values([
      {
        orgId: a,
        resourceId: idleVm!.id,
        anomalyType: "idle_instance",
        severity: "high",
        score: 0.92,
        detectedAt: new Date(now - HOUR),
        metricSnapshot: { cpuutilization: 1 },
      },
      {
        orgId: a,
        resourceId: disk!.id,
        anomalyType: "unused_volume",
        severity: "medium",
        score: 0.7,
        detectedAt: new Date(now - 3 * HOUR),
        resolved: true,
        resolvedAt: new Date(now - 2 * HOUR),
      },
    ])
    .returning();
  const [otherAnomaly] = await db
    .insert(anomalies)
    .values({
      orgId: b,
      resourceId: otherVm!.id,
      anomalyType: "cost_spike",
      severity: "critical",
      score: 1,
    })
    .returning();

  const [pendingStop, doneDelete, doneLabel] = await db
    .insert(actions)
    .values([
      {
        orgId: a,
        anomalyId: idleAnomaly!.id,
        resourceId: idleVm!.id,
        actionType: "stop_instance",
        status: "pending_approval",
        reversible: true,
        savingsMonthlyProjected: 138.7,
        policyReason: "High-impact action requires approval",
      },
      {
        orgId: a,
        anomalyId: diskAnomaly!.id,
        resourceId: disk!.id,
        actionType: "delete_disk",
        status: "success",
        reversible: false,
        savingsHourly: 0.01,
        savingsMonthlyProjected: 7.3,
        executedAt: new Date(now - 2 * HOUR),
      },
      {
        orgId: a,
        resourceId: bucket!.id,
        actionType: "label_resource",
        status: "success",
        reversible: true,
        savingsMonthlyProjected: 0,
        executedAt: new Date(now - HOUR),
      },
    ])
    .returning();

  await db.insert(simulationEvents).values({
    orgId: a,
    scenario: "idle_instance",
    resourceExternalId: "vm-idle",
    description: "demo",
    triggeredBy: "manual",
  });

  return {
    orgA: a,
    orgB: b,
    res: { vm: vm!, idleVm: idleVm!, disk: disk!, bucket: bucket!, otherVm: otherVm! },
    anomaly: { idle: idleAnomaly!, disk: diskAnomaly!, other: otherAnomaly! },
    action: { pendingStop: pendingStop!, doneDelete: doneDelete!, doneLabel: doneLabel! },
  };
}
