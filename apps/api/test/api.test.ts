import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setup } from "./helpers";

let t: Awaited<ReturnType<typeof setup>>;

beforeAll(async () => {
  t = await setup();
}, 60_000);
afterAll(async () => {
  await t?.close();
});

/** Call as the owner (admin of A and B), in org A unless another org id is given. */
async function call(
  method: "GET" | "POST" | "PATCH" | "DELETE",
  url: string,
  body?: unknown,
  org: string | null = t.orgA,
  token: string | null = t.users.owner.token,
) {
  const res = await t.app.inject({
    method,
    url,
    headers: {
      ...(org ? { "x-org-id": org } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    ...(body === undefined ? {} : { payload: body as object }),
  });
  return { status: res.statusCode, body: res.body ? res.json() : null };
}

describe("tenancy", () => {
  it("serves /health without an org", async () => {
    expect((await call("GET", "/health", undefined, null)).status).toBe(200);
  });

  it("rejects /api requests without a token or a valid org the caller belongs to", async () => {
    expect((await call("GET", "/api/resources", undefined, t.orgA, null)).status).toBe(401);
    expect((await call("GET", "/api/resources", undefined, t.orgA, "garbage")).status).toBe(401);
    expect((await call("GET", "/api/resources", undefined, "not-a-uuid")).status).toBe(400);
    // Unknown and foreign organizations look the same: no probing for ids.
    expect(
      (await call("GET", "/api/resources", undefined, "00000000-0000-4000-8000-000000000000"))
        .status,
    ).toBe(403);
    expect(
      (await call("GET", "/api/resources", undefined, t.orgB, t.users.viewer.token)).status,
    ).toBe(403);
  });

  it("picks the only organization when no header is sent, and asks otherwise", async () => {
    const viewer = await call("GET", "/api/resources", undefined, null, t.users.viewer.token);
    expect(viewer).toMatchObject({ status: 200, body: { total: 4 } });
    const owner = await call("GET", "/api/resources", undefined, null);
    expect(owner.status).toBe(400);
    expect(owner.body.message).toMatch(/x-org-id/);
  });

  it("never returns another org's rows", async () => {
    const a = await call("GET", "/api/resources");
    expect(a.body.total).toBe(4);
    expect(a.body.data.map((r: { externalId: string }) => r.externalId)).not.toContain("vm-b");

    const b = await call("GET", "/api/resources", undefined, t.orgB);
    expect(b.body.data.map((r: { externalId: string }) => r.externalId)).toEqual(["vm-b"]);

    expect((await call("GET", `/api/resources/${t.res.otherVm.id}`)).status).toBe(404);
    expect(
      (
        await call("PATCH", `/api/anomalies/${t.anomaly.other.id}/feedback`, {
          feedback: "confirmed",
        })
      ).status,
    ).toBe(404);
  });
});

describe("resources", () => {
  it("merges legacy metadata.labels into tags and derives instance type", async () => {
    const { body } = await call("GET", `/api/resources/${t.res.idleVm.id}`);
    expect(body.tags).toEqual({ env: "dev" });
    expect(body.instanceType).toBe("n1-standard-4");
    expect(body.monthlyCost).toBeCloseTo(138.7, 1);
  });

  it("filters by type", async () => {
    const { body } = await call("GET", "/api/resources?resourceType=disk");
    expect(body.data).toHaveLength(1);
  });
});

describe("dashboard", () => {
  it("summarises the org", async () => {
    const { status, body } = await call("GET", "/api/dashboard/summary");
    expect(status).toBe(200);
    expect(body).toMatchObject({
      totalResources: 4,
      activeResources: 3,
      openAnomalies: 1,
      anomalies24h: 2,
      pendingApprovals: 1,
      actionsTaken: 2,
      totalMonthlySavings: 7.3,
    });
    expect(body.currentHourlyCost).toBeCloseTo(0.19 + 0.19 + 0.01 + 0.002, 6);
  });

  it("buckets the anomaly timeline", async () => {
    const { body } = await call("GET", "/api/dashboard/anomaly-timeline?hours=24");
    expect(body.bucket).toBe("hour");
    const detected = body.data.reduce((s: number, r: { detected: number }) => s + r.detected, 0);
    const resolved = body.data.reduce((s: number, r: { resolved: number }) => s + r.resolved, 0);
    expect([detected, resolved]).toEqual([2, 1]);
    expect(new Date(body.data[0].bucket).getUTCMinutes()).toBe(0);
  });

  it("reports the ML service as offline and scheduler fields as unknown", async () => {
    const { body } = await call("GET", "/api/dashboard/pipeline-status");
    expect(body).toMatchObject({
      mlOnline: false,
      lastRunAt: null,
      cyclesCompleted: 0,
      isRunning: false,
      workerMode: "off",
    });
  });

  it("answers 503 for scans when no worker runs", async () => {
    expect((await call("POST", "/api/dashboard/trigger-scan")).status).toBe(503);
  });
});

describe("anomalies", () => {
  it("lists with resource and latest action", async () => {
    const { body } = await call("GET", "/api/anomalies?resolved=false");
    expect(body.data).toHaveLength(1);
    expect(body.data[0]).toMatchObject({
      anomalyType: "idle_instance",
      resource: { externalId: "vm-idle" },
      action: { actionType: "stop_instance", status: "pending_approval" },
    });
  });

  it("aggregates stats and a full 7×24 heatmap", async () => {
    const stats = await call("GET", "/api/anomalies/stats");
    expect(stats.body.data).toHaveLength(2);
    const heat = await call("GET", "/api/anomalies/heatmap");
    expect(heat.body.cells).toHaveLength(168);
    expect(heat.body.cells.reduce((s: number, c: { count: number }) => s + c.count, 0)).toBe(2);
  });

  it("records false-positive feedback", async () => {
    const r = await call("PATCH", `/api/anomalies/${t.anomaly.disk.id}/feedback`, {
      feedback: "not_an_issue",
    });
    expect(r.body.feedback).toBe("not_an_issue");
    expect(
      (await call("PATCH", `/api/anomalies/${t.anomaly.disk.id}/feedback`, { feedback: "x" }))
        .status,
    ).toBe(400);
  });
});

describe("actions", () => {
  it("computes savings from successful actions only", async () => {
    const { body } = await call("GET", "/api/actions/savings");
    expect(body.summary).toMatchObject({
      totalMonthly: 7.3,
      successful: 2,
      pending: 1,
      totalActions: 3,
    });
    expect(body.byType[0]).toMatchObject({ actionType: "delete_disk", savings: 7.3 });
  });

  it("exposes approve/rollback eligibility", async () => {
    const { body } = await call("GET", "/api/actions");
    const byType = Object.fromEntries(
      body.data.map((a: { actionType: string }) => [a.actionType, a]),
    );
    expect(byType.stop_instance).toMatchObject({ canApprove: true, canRollback: false });
    expect(byType.delete_disk).toMatchObject({
      canApprove: false,
      canRollback: false,
      reversible: false,
    });
    expect(byType.label_resource).toMatchObject({ canRollback: true });
  });

  it("approves once, records an audit event, and refuses a second decision", async () => {
    const url = `/api/actions/${t.action.pendingStop.id}`;
    const first = await call("POST", `${url}/approve`, { note: "looks idle" });
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ status: "approved", canApprove: false });
    expect(first.body.decidedAt).not.toBeNull();
    expect(first.body.decidedBy).toBe(t.users.owner.id);

    const again = await call("POST", `${url}/reject`, {});
    expect(again.status).toBe(409);

    const detail = await call("GET", url);
    expect(detail.body.events).toEqual([
      expect.objectContaining({
        fromStatus: "pending_approval",
        toStatus: "approved",
        actorType: "user",
        actorUserId: t.users.owner.id,
        note: "looks idle",
      }),
    ]);
  });

  it("validates rollback eligibility before queueing it", async () => {
    expect((await call("POST", `/api/actions/${t.action.doneDelete.id}/rollback`)).status).toBe(
      409,
    );
    const r = await call("POST", `/api/actions/${t.action.doneLabel.id}/rollback`);
    expect(r.status).toBe(503);
    expect(
      (await call("POST", `/api/actions/00000000-0000-4000-8000-000000000000/rollback`)).status,
    ).toBe(404);
  });
});

describe("budgets", () => {
  it("creates, lists and deletes", async () => {
    const created = await call("POST", "/api/budgets", {
      name: "Compute",
      resourceType: "compute",
      monthlyLimit: 200,
      alertThresholds: [100, 50],
    });
    expect(created.status).toBe(201);
    expect(created.body.alertThresholds).toEqual([50, 100]);

    expect((await call("GET", "/api/budgets")).body.data).toHaveLength(1);
    expect((await call("GET", "/api/budgets", undefined, t.orgB)).body.data).toHaveLength(0);

    expect(
      (await call("DELETE", `/api/budgets/${created.body.id}`, undefined, t.orgB)).status,
    ).toBe(404);
    expect((await call("DELETE", `/api/budgets/${created.body.id}`)).status).toBe(204);
  });

  it("rejects invalid budgets", async () => {
    const r = await call("POST", "/api/budgets", {
      name: "x",
      resourceType: null,
      monthlyLimit: -1,
    });
    expect(r.status).toBe(400);
  });
});

describe("costs", () => {
  it("reports the hourly cost rate without double counting samples", async () => {
    const { body } = await call("GET", "/api/costs/trend?hours=6");
    expect(body.bucket).toBe("hour");
    for (const row of body.data) {
      // two VMs at $0.19/hr, sampled twice per hour
      expect(row.hourlyCost).toBeCloseTo(0.38, 6);
      expect(row.resourceCount).toBe(2);
    }
  });

  it("uses only service-level samples for service totals", async () => {
    const svc = await call("GET", "/api/costs/by-service");
    expect(svc.body.data).toEqual([
      expect.objectContaining({ service: "Compute Engine", total: 9 }),
      expect.objectContaining({ service: "Persistent Disk", total: 0.3 }),
    ]);
    const daily = await call("GET", "/api/costs/daily");
    expect(daily.body.data.length).toBeGreaterThanOrEqual(2);
  });

  it("groups run-rate by label", async () => {
    const { body } = await call("GET", "/api/costs/by-label");
    const labels = Object.fromEntries(
      body.data.map((r: { label: string; count: number }) => [r.label, r.count]),
    );
    expect(labels).toMatchObject({ "env:prod": 2, "env:dev": 1, unlabeled: 1 });
  });

  it("forecasts the next 7 days", async () => {
    const { body } = await call("GET", "/api/costs/forecast");
    expect(body.forecast).toHaveLength(168);
    expect(body.forecast[0].yhat).toBeCloseTo(0.38, 1);
  });

  it("estimates a what-if change for a resource", async () => {
    const { status, body } = await call("POST", "/api/costs/what-if", {
      resourceId: t.res.idleVm.id,
      changeType: "machine_type",
      newValue: "e2-medium",
    });
    expect(status).toBe(200);
    expect(body.resource.externalId).toBe("vm-idle");
    expect(body.savingsMonthly).toBeGreaterThan(0);
    expect(body.historicalAvgHourly).toBeCloseTo(0.19, 6);
    expect(
      (await call("GET", "/api/costs/what-if/options")).body.machineTypes.length,
    ).toBeGreaterThan(5);
  });
});

describe("governance and intelligence", () => {
  it("builds the compliance report", async () => {
    const { body } = await call("GET", "/api/compliance");
    const types = body.riskItems.map((r: { type: string }) => r.type);
    expect(types).toEqual(
      expect.arrayContaining([
        "public_bucket",
        "orphan_disk",
        "unapproved_region",
        "idle_not_stopped",
        "untagged_resource",
      ]),
    );
    expect(body.summary.actionsTaken30d).toBe(2);
  });

  it("recommends stopping the idle VM", async () => {
    const basic = await call("GET", "/api/recommendations");
    expect(basic.body.data.map((r: { resourceId: string }) => r.resourceId)).toContain("vm-idle");

    const smart = await call("GET", "/api/analytics/recommendations");
    expect(smart.status).toBe(200);
    expect(smart.body.count).toBe(smart.body.data.length);
  });

  it("classifies, breaks down and decides", async () => {
    const cls = await call("GET", "/api/analytics/classification");
    expect(cls.body.summary.total).toBe(3);
    const breakdown = await call("GET", "/api/analytics/cost-breakdown");
    expect(breakdown.body.fleet.resourceCount).toBe(4);
    const decisions = await call("GET", "/api/analytics/decisions");
    expect(decisions.status).toBe(200);
    const sim = await call("POST", "/api/analytics/simulate-scenario", {
      id: t.res.idleVm.id,
      scenario: "stop",
    });
    expect(sim.body.monthlySavings).toBeGreaterThan(0);
  });
});

describe("simulation", () => {
  it("lists scenarios and history; triggering needs a worker", async () => {
    expect((await call("GET", "/api/simulation/scenarios")).body.scenarios).toHaveLength(5);
    expect((await call("GET", "/api/simulation/history")).body.data).toHaveLength(1);
    expect(
      (await call("POST", "/api/simulation/trigger", { scenario: "idle_instance" })).status,
    ).toBe(503);
    expect((await call("POST", "/api/simulation/trigger", { scenario: "nope" })).status).toBe(400);
  });
});

describe("OpenAPI", () => {
  it("documents every route with a unique operationId", () => {
    const doc = t.app.swagger() as {
      paths: Record<string, Record<string, { operationId?: string }>>;
    };
    const ops = Object.values(doc.paths).flatMap((p) => Object.values(p).map((o) => o.operationId));
    expect(ops.every(Boolean)).toBe(true);
    expect(new Set(ops).size).toBe(ops.length);
    expect(ops.length).toBeGreaterThanOrEqual(30);
  });

  it("matches the committed openapi.json (regenerate: pnpm --filter @tesseract/api-client generate)", () => {
    const committed = JSON.parse(
      readFileSync(new URL("../../../packages/api-client/openapi.json", import.meta.url), "utf8"),
    );
    expect(JSON.parse(JSON.stringify(t.app.swagger()))).toEqual(committed);
  });
});
