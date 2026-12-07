import { describe, expect, it } from "vitest";
import { plannedChange, rollbackPatch } from "./changes";
import { createAdapter, DemoAdapter, GcpAdapter, METRIC } from "./index";

const SINCE = new Date("2026-06-01T10:00:00Z");
const UNTIL = new Date("2026-06-01T12:00:00Z");

describe("DemoAdapter", () => {
  const adapter = new DemoAdapter("demo-project");

  it("seeds a fleet once, then mirrors stored resources", async () => {
    const fleet = await adapter.listResources([]);
    expect(fleet.map((r) => r.name)).toContain("batch-1");
    expect(fleet.every((r) => r.externalId.startsWith("demo-project/"))).toBe(true);
    const stopped = { ...fleet[0]!, status: "STOPPED" };
    expect(await adapter.listResources([stopped])).toEqual([stopped]);
  });

  it("generates deterministic metrics, none for stopped VMs", async () => {
    const fleet = await adapter.listResources([]);
    const a = await adapter.collectMetrics(fleet, SINCE, UNTIL);
    const b = await adapter.collectMetrics(fleet, SINCE, UNTIL);
    expect(a).toEqual(b);
    const idleCpu = a.filter(
      (m) => m.externalId.endsWith("/vm/batch-1") && m.metricName === METRIC.cpu,
    );
    expect(idleCpu).toHaveLength(24);
    expect(Math.max(...idleCpu.map((m) => m.value))).toBeLessThan(5);

    const stopped = fleet.map((r) => (r.name === "batch-1" ? { ...r, status: "STOPPED" } : r));
    const c = await adapter.collectMetrics(stopped, SINCE, UNTIL);
    expect(c.some((m) => m.externalId.endsWith("/vm/batch-1"))).toBe(false);
  });

  it("stops and restarts a VM through patches", async () => {
    const vm = (await adapter.listResources([])).find((r) => r.name === "batch-1")!;
    const out = await adapter.execute("stop_instance", vm, {});
    expect(out).toMatchObject({
      success: true,
      costAfterHourly: 0,
      resourcePatch: { status: "STOPPED", hourlyCost: 0 },
      stateBefore: { status: "RUNNING", hourlyCost: vm.hourlyCost },
    });
    const back = await adapter.rollback(
      "stop_instance",
      { ...vm, ...out.resourcePatch },
      out.stateBefore,
    );
    expect(back.resourcePatch).toEqual({ status: "RUNNING", hourlyCost: vm.hourlyCost });
  });
});

describe("plannedChange / rollbackPatch", () => {
  const fn = {
    externalId: "fn",
    resourceType: "cloud_function" as const,
    name: "fn",
    status: "ACTIVE",
    region: "us-central1",
    tags: { team: "x" },
    hourlyCost: 0.02,
    instanceType: null,
    metadata: { maxInstanceCount: 100 },
  };

  it("caps and restores a function's max instances", () => {
    const c = plannedChange("cap_instances", fn, { maxInstances: 3 });
    expect(c.resourcePatch.metadata).toMatchObject({ maxInstanceCount: 3 });
    const r = rollbackPatch(
      "cap_instances",
      { ...fn, metadata: { maxInstanceCount: 3 } },
      c.stateBefore,
    );
    expect(r.patch.metadata).toEqual({ maxInstanceCount: 100 });
  });

  it("removes only Tesseract's labels on rollback", () => {
    const c = plannedChange("label_resource", fn, {});
    const after = { ...fn, tags: { ...c.resourcePatch.tags!, owner: "added-later" } };
    expect(rollbackPatch("label_resource", after, c.stateBefore).patch.tags).toEqual({
      team: "x",
      owner: "added-later",
    });
  });

  it("refuses wrong resource types and disk rollback", () => {
    expect(() => plannedChange("stop_instance", fn, {})).toThrow(/isn't supported/);
    expect(() => rollbackPatch("delete_disk", fn, {})).toThrow(/snapshot/);
  });
});

describe("createAdapter", () => {
  const account = {
    provider: "gcp" as const,
    externalId: "p",
    defaultRegion: null,
    credentialsRef: null,
  };
  it("uses the demo adapter in demo mode or for demo accounts", () => {
    expect(createAdapter(account, "demo")).toBeInstanceOf(DemoAdapter);
    expect(createAdapter({ ...account, credentialsRef: "demo" }, "live")).toBeInstanceOf(
      DemoAdapter,
    );
    expect(createAdapter(account, "live")).toBeInstanceOf(GcpAdapter);
  });
});
