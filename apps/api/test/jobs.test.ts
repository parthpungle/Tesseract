/**
 * API + embedded pipeline on PGlite: the endpoints that phase 2 answered
 * with 501 now queue real work, and dashboards get realtime events.
 */
import { actions, type Database, organizations, policies, resources } from "@tesseract/db";
import { createTestDb } from "@tesseract/db/testing";
import {
  createPipeline,
  InMemoryQueue,
  pipelineClient,
  pipelineConfigFromEnv,
} from "@tesseract/pipeline";
import { eq } from "drizzle-orm";
import { io as connect, type Socket } from "socket.io-client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app";
import { loadConfig } from "../src/config";
import { attachRealtime } from "../src/realtime";
import { createUser } from "./helpers";

let t: Awaited<ReturnType<typeof createTestDb>>;
let db: Database;
let app: Awaited<ReturnType<typeof buildApp>>;
let queue: InMemoryQueue;
let orgId: string;
let otherOrgId: string;
let base: string;
let token: string;
let otherToken: string;
const received: { event: string; data: unknown }[] = [];
const otherReceived: string[] = [];
const sockets: Socket[] = [];

const call = async (method: "GET" | "POST", url: string, body?: unknown, org = orgId) => {
  const res = await app.inject({
    method,
    url,
    headers: { "x-org-id": org, authorization: `Bearer ${token}` },
    ...(body === undefined ? {} : { payload: body as object }),
  });
  return { status: res.statusCode, body: res.json() };
};

const open = (auth: { token?: string; orgId?: string }) =>
  new Promise<Socket>((resolve, reject) => {
    const s = connect(base, {
      auth,
      transports: ["websocket"],
      reconnection: false,
    });
    sockets.push(s);
    s.on("connect", () => resolve(s));
    s.on("connect_error", reject);
  });

const actionOn = async (name: string) => {
  const [r] = await db.select().from(resources).where(eq(resources.name, name));
  const rows = await db.select().from(actions).where(eq(actions.resourceId, r!.id));
  return rows[0]!;
};

beforeAll(async () => {
  t = await createTestDb();
  db = t.db;
  const [a] = await db.insert(organizations).values({ name: "A", slug: "a" }).returning();
  const [b] = await db.insert(organizations).values({ name: "B", slug: "b" }).returning();
  orgId = a!.id;
  otherOrgId = b!.id;
  token = (await createUser(db, "admin@a.test", [{ orgId, role: "admin" }])).token;
  otherToken = (await createUser(db, "admin@b.test", [{ orgId: otherOrgId, role: "admin" }])).token;
  await db.insert(policies).values({
    orgId,
    name: "Dev auto-fix",
    protectedTags: { env: "production" },
    autoApproveActions: ["stop_instance", "label_resource"],
    minAutoConfidence: 0.8,
  });

  const config = loadConfig({
    NODE_ENV: "test",
    API_DOCS: "false",
    ML_SERVICE_URL: "http://127.0.0.1:9",
    WORKER_MODE: "embedded",
  });
  queue = new InMemoryQueue({ autoRun: false });
  app = await buildApp({ db, config, logger: false, jobs: pipelineClient(queue) });
  const realtime = attachRealtime(app, { config });
  const pipeline = createPipeline({
    db,
    queue,
    publisher: realtime.publisher,
    config: { ...pipelineConfigFromEnv(config), mlServiceUrl: null },
  });
  await pipeline.start({ runNow: false });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const addr = app.server.address();
  base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
  // PGlite boot + migrations compete with the other test files for CPU.
}, 60_000);

afterAll(async () => {
  for (const s of sockets) s.close();
  await queue.close();
  await app.close();
  await t.close();
});

describe("realtime", () => {
  it("rejects sockets without a valid token and membership", async () => {
    await expect(open({ orgId })).rejects.toThrow(/Missing token/);
    await expect(open({ token: "nope", orgId })).rejects.toThrow(/Invalid token/);
    await expect(open({ token, orgId: otherOrgId })).rejects.toThrow(/not a member/);
  });

  it("joins the organization's room", async () => {
    const s = await open({ token, orgId });
    s.onAny((event, data) => received.push({ event, data }));
    // No orgId: a user with one organization gets that one.
    const other = await open({ token: otherToken });
    other.onAny((event) => otherReceived.push(event));
  });
});

describe("scan → detect → plan → execute", () => {
  it("queues a scan and runs the pipeline", async () => {
    const r = await call("POST", "/api/dashboard/trigger-scan");
    expect(r).toMatchObject({ status: 202, body: { message: "Scan queued" } });
    await queue.drain();

    expect((await actionOn("batch-1")).status).toBe("success");
    expect((await actionOn("legacy-1")).status).toBe("rejected");
    expect((await actionOn("orphan-1")).status).toBe("pending_approval");

    const status = await call("GET", "/api/dashboard/pipeline-status");
    expect(status.body).toMatchObject({
      cyclesCompleted: 1,
      isRunning: false,
      lastRunStatus: "success",
      lastError: null,
      workerMode: "embedded",
    });
    expect(status.body.nextRunIn).toBeGreaterThan(0);
  });

  it("pushed events only to the organization's sockets", async () => {
    await new Promise((r) => setTimeout(r, 100));
    const names = new Set(received.map((e) => e.event));
    for (const e of ["pipeline.status", "anomaly.detected", "action.pending", "action.completed"]) {
      expect(names).toContain(e);
    }
    expect(otherReceived).toEqual([]);
  });

  it("executes an approved action (disk snapshotted first)", async () => {
    const del = await actionOn("orphan-1");
    const r = await call("POST", `/api/actions/${del.id}/approve`, { note: "ok to delete" });
    expect(r).toMatchObject({ status: 200, body: { status: "approved" } });
    await queue.drain();

    const done = await call("GET", `/api/actions/${del.id}`);
    expect(done.body).toMatchObject({ status: "success", canRollback: false });
    expect(done.body.details.snapshot.snapshotId).toMatch(/^orphan-1-snap-/);
    expect(
      done.body.events.map(
        (e: { toStatus: string; actorType: string }) => `${e.toStatus}:${e.actorType}`,
      ),
    ).toEqual(["pending_approval:system", "approved:user", "executing:system", "success:system"]);
  });

  it("rolls back through the worker", async () => {
    const stop = await actionOn("batch-1");
    const r = await call("POST", `/api/actions/${stop.id}/rollback`);
    expect(r).toMatchObject({ status: 202, body: { id: stop.id } });
    await queue.drain();
    expect((await actionOn("batch-1")).status).toBe("rolled_back");
    const [vm] = await db.select().from(resources).where(eq(resources.name, "batch-1"));
    expect(vm!.status).toBe("RUNNING");
    expect((await call("POST", `/api/actions/${stop.id}/rollback`)).status).toBe(409);
  });

  it("runs a simulation", async () => {
    const r = await call("POST", "/api/simulation/trigger", { scenario: "runaway_function" });
    expect(r.status).toBe(202);
    await queue.drain();
    const history = await call("GET", "/api/simulation/history");
    expect(history.body.data[0]).toMatchObject({
      scenario: "runaway_function",
      triggeredBy: "manual",
    });
    expect((await actionOn("thumbnailer")).actionType).toBe("cap_instances");
    const [vm] = await db.select().from(resources).where(eq(resources.name, "batch-1"));
    const again = (await db.select().from(actions).where(eq(actions.resourceId, vm!.id))).find(
      (a) => a.status === "pending_approval",
    );
    expect(again?.policyReason).toMatch(/rolled back/);
  });

  it("reports success KPIs", async () => {
    const { status, body } = await call("GET", "/api/analytics/kpis?days=7");
    expect(status).toBe(200);
    expect(body).toMatchObject({
      windowDays: 7,
      actionsExecuted: 2,
      autoExecuted: 1,
      autoFixRate: 0.5,
      blockedByGuardrails: 1,
      // The function cap, and batch-1 again: still idle after the rollback,
      // so re-detected, but the rollback cool-off now requires approval.
      approvalsPending: 2,
      approvalWaitSeconds: { samples: 1 },
      falsePositiveRate: null,
    });
    expect(body.anomaliesDetected).toBeGreaterThanOrEqual(4);
    expect(body.detectionLatencySeconds.samples).toBeGreaterThan(0);
    expect(body.detectionLatencySeconds.avg).toBeGreaterThan(0);
    expect(body.timeToFixSeconds.samples).toBe(2);
    expect(body.savingsMonthly).toBeGreaterThan(0);
  });
});
