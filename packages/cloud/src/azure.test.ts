import { describe, expect, it, vi } from "vitest";
import {
  AzureAdapter,
  type AzureClients,
  azurePowerState,
  createAdapter,
  METRIC,
  type ResourceSnapshot,
  resourceGroupOf,
} from "./index";

const SINCE = new Date("2026-06-01T10:00:00Z");
const UNTIL = new Date("2026-06-01T12:00:00Z");
const SUB = "/subscriptions/0000-sub";
const rid = (rg: string, type: string, name: string) =>
  `${SUB}/resourceGroups/${rg}/providers/${type}/${name}`;

const VM_WEB = rid("prod-rg", "Microsoft.Compute/virtualMachines", "web-1");
const VM_BATCH = rid("dev-rg", "Microsoft.Compute/virtualMachines", "batch-1");
const DISK_ORPHAN = rid("dev-rg", "Microsoft.Compute/disks", "orphan-1");
const DISK_DATA = rid("prod-rg", "Microsoft.Compute/disks", "data-1");
const FN = rid("dev-rg", "Microsoft.Web/sites", "thumbnailer");
const WEBAPP = rid("dev-rg", "Microsoft.Web/sites", "portal");
const STORAGE = rid("prod-rg", "Microsoft.Storage/storageAccounts", "assets");

async function* pages<T>(items: T[]): AsyncGenerator<T> {
  yield* items;
}

function setup(overrides: { listVms?: () => AsyncGenerator<unknown> } = {}) {
  const compute = {
    virtualMachines: {
      listAll: vi.fn(
        overrides.listVms ??
          (() =>
            pages([
              {
                id: VM_WEB,
                name: "web-1",
                location: "eastus",
                tags: { env: "production" },
                hardwareProfile: { vmSize: "Standard_D2s_v5" },
                instanceView: {
                  statuses: [
                    { code: "ProvisioningState/succeeded" },
                    { code: "PowerState/running" },
                  ],
                },
              },
              {
                id: VM_BATCH,
                name: "batch-1",
                location: "eastus",
                hardwareProfile: { vmSize: "Standard_B2s" },
                instanceView: { statuses: [{ code: "PowerState/deallocated" }] },
              },
            ])),
      ),
      deallocate: vi.fn(async () => undefined),
      start: vi.fn(async () => undefined),
    },
    disks: {
      list: vi.fn(() =>
        pages([
          {
            id: DISK_ORPHAN,
            name: "orphan-1",
            location: "eastus",
            diskSizeGB: 128,
            sku: { name: "Premium_LRS" },
            diskState: "Unattached",
          },
          {
            id: DISK_DATA,
            name: "data-1",
            location: "eastus",
            diskSizeGB: 64,
            sku: { name: "StandardSSD_LRS" },
            diskState: "Attached",
            managedBy: VM_WEB,
          },
        ]),
      ),
      delete: vi.fn(async () => undefined),
    },
    snapshots: {
      createOrUpdate: vi.fn(async (_rg: string, name: string, _body: unknown) => ({
        id: `snap/${name}`,
      })),
    },
  };
  const web = {
    webApps: {
      list: vi.fn(() =>
        pages([
          {
            id: FN,
            name: "thumbnailer",
            kind: "functionapp,linux",
            state: "Running",
            location: "eastus",
          },
          { id: WEBAPP, name: "portal", kind: "app", state: "Running", location: "eastus" },
        ]),
      ),
      getConfiguration: vi.fn(async () => ({ functionAppScaleLimit: 200 })),
      updateConfiguration: vi.fn(async () => ({})),
    },
  };
  const storage = {
    storageAccounts: {
      list: vi.fn(() =>
        pages([
          {
            id: STORAGE,
            name: "assets",
            location: "eastus",
            sku: { name: "Standard_LRS" },
            kind: "StorageV2",
          },
        ]),
      ),
    },
  };
  const monitor = {
    metrics: {
      list: vi.fn(async (_uri: string, options: { metricnames: string }) => ({
        timespan: "",
        value: options.metricnames.split(",").map((name) => ({
          name: { value: name },
          timeseries: [
            {
              data: [
                { timeStamp: new Date("2026-06-01T10:05:00Z"), average: 3, total: 600 },
                { timeStamp: new Date("2026-06-01T10:10:00Z"), average: 4 },
              ],
            },
          ],
        })),
      })),
    },
  };
  const resources = { tagsOperations: { updateAtScope: vi.fn(async () => ({})) } };
  const adapter = new AzureAdapter({
    subscriptionId: "0000-sub",
    clients: { compute, web, storage, monitor, resources } as unknown as AzureClients,
  });
  return { adapter, compute, web, monitor, resources };
}

const byId = async (adapter: AzureAdapter, id: string): Promise<ResourceSnapshot> => {
  const found = (await adapter.listResources()).find((r) => r.externalId === id);
  if (!found) throw new Error(`no ${id}`);
  return found;
};

describe("Azure helpers", () => {
  it("parses resource groups and power states", () => {
    expect(resourceGroupOf(VM_WEB)).toBe("prod-rg");
    expect(resourceGroupOf(VM_WEB.replace("resourceGroups", "resourcegroups"))).toBe("prod-rg");
    expect(() => resourceGroupOf("/subscriptions/x")).toThrow(/resource group/);
    expect(azurePowerState("PowerState/running")).toBe("RUNNING");
    expect(azurePowerState("PowerState/deallocated")).toBe("STOPPED");
    expect(azurePowerState("PowerState/stopped")).toBe("POWERED_OFF");
    expect(azurePowerState(undefined)).toBe("UNKNOWN");
  });
});

describe("AzureAdapter inventory", () => {
  it("maps VMs, disks, function apps and storage accounts", async () => {
    const { adapter, compute } = setup();
    const all = await adapter.listResources();
    expect(compute.virtualMachines.listAll).toHaveBeenCalledWith({ statusOnly: "true" });
    // The plain web app isn't a function app.
    expect(all.map((r) => r.externalId).sort()).toEqual(
      [VM_WEB, VM_BATCH, DISK_ORPHAN, DISK_DATA, FN, STORAGE].sort(),
    );
    expect(all.find((r) => r.externalId === VM_WEB)).toMatchObject({
      resourceType: "compute",
      name: "web-1",
      status: "RUNNING",
      region: "eastus",
      tags: { env: "production" },
      hourlyCost: 0.096,
      instanceType: "Standard_D2s_v5",
      metadata: { resourceGroup: "prod-rg" },
    });
    expect(all.find((r) => r.externalId === VM_BATCH)).toMatchObject({
      status: "STOPPED",
      hourlyCost: 0,
    });
    expect(all.find((r) => r.externalId === DISK_ORPHAN)).toMatchObject({
      resourceType: "disk",
      status: "unattached",
      hourlyCost: (128 * 0.15) / 730,
    });
    expect(all.find((r) => r.externalId === DISK_DATA)!.status).toBe("attached");
    expect(all.find((r) => r.externalId === FN)).toMatchObject({
      resourceType: "cloud_function",
      status: "active",
    });
    expect(all.find((r) => r.externalId === STORAGE)!.resourceType).toBe("gcs");
  });

  it("fails the whole inventory when one part fails", async () => {
    const { adapter } = setup({
      // biome-ignore lint/correctness/useYield: fails before the first page
      listVms: async function* () {
        throw new Error("AuthorizationFailed");
      },
    });
    await expect(adapter.listResources()).rejects.toThrow(/Azure inventory failed/);
  });
});

describe("AzureAdapter metrics", () => {
  it("reads Azure Monitor for running VMs and active function apps", async () => {
    const { adapter, monitor } = setup();
    const metrics = await adapter.collectMetrics(await adapter.listResources(), SINCE, UNTIL);
    expect(monitor.metrics.list).toHaveBeenCalledTimes(2);
    expect(monitor.metrics.list).toHaveBeenCalledWith(VM_WEB, {
      timespan: "2026-06-01T10:00:00.000Z/2026-06-01T12:00:00.000Z",
      interval: "PT5M",
      metricnames: "Percentage CPU,Network In Total,Network Out Total",
      aggregation: "average,total",
    });
    const cpu = metrics.filter((m) => m.externalId === VM_WEB && m.metricName === METRIC.cpu);
    expect(cpu.map((m) => m.value)).toEqual([3, 4]);
    // Totals per 5 minutes → bytes/s; the point without a total is skipped.
    const netIn = metrics.filter((m) => m.metricName === METRIC.networkIn);
    expect(netIn.map((m) => m.value)).toEqual([2]);
    const inv = metrics.filter((m) => m.metricName === METRIC.invocations);
    expect(inv.map((m) => [m.externalId, m.value])).toEqual([[FN, 600]]);
  });
});

describe("AzureAdapter actions", () => {
  it("deallocates a VM and starts it on rollback", async () => {
    const { adapter, compute } = setup();
    const vm = await byId(adapter, VM_WEB);
    const out = await adapter.execute("stop_instance", vm, {});
    expect(compute.virtualMachines.deallocate).toHaveBeenCalledWith("prod-rg", "web-1");
    expect(out.resourcePatch).toEqual({ status: "STOPPED", hourlyCost: 0 });
    const back = await adapter.rollback(
      "stop_instance",
      { ...vm, status: "STOPPED" },
      out.stateBefore,
    );
    expect(compute.virtualMachines.start).toHaveBeenCalledWith("prod-rg", "web-1");
    expect(back.resourcePatch.status).toBe("RUNNING");
  });

  it("caps a function app's scale-out and restores the live previous limit", async () => {
    const { adapter, web } = setup();
    const fn = await byId(adapter, FN);
    const out = await adapter.execute("cap_instances", fn, { maxInstances: 5 });
    expect(out.stateBefore.maxInstanceCount).toBe(200);
    expect(web.webApps.updateConfiguration).toHaveBeenLastCalledWith("dev-rg", "thumbnailer", {
      functionAppScaleLimit: 5,
    });
    await adapter.rollback("cap_instances", fn, out.stateBefore);
    expect(web.webApps.updateConfiguration).toHaveBeenLastCalledWith("dev-rg", "thumbnailer", {
      functionAppScaleLimit: 200,
    });
  });

  it("snapshots a disk by copy, then deletes it", async () => {
    const { adapter, compute } = setup();
    const disk = await byId(adapter, DISK_ORPHAN);
    const snap = await adapter.snapshotDisk(disk);
    const [rg, name, body] = compute.snapshots.createOrUpdate.mock.calls[0]!;
    expect(rg).toBe("dev-rg");
    expect(name).toMatch(/^orphan-1-tesseract-\d+$/);
    expect(body).toMatchObject({
      location: "eastus",
      incremental: true,
      creationData: { createOption: "Copy", sourceResourceId: DISK_ORPHAN },
    });
    expect(snap.snapshotId).toBe(`snap/${name}`);
    await adapter.execute("delete_disk", disk, {});
    expect(compute.disks.delete).toHaveBeenCalledWith("dev-rg", "orphan-1");
  });

  it("merges only new tags and deletes only review tags on rollback", async () => {
    const { adapter, resources } = setup();
    const vm = await byId(adapter, VM_WEB);
    const out = await adapter.execute("label_resource", vm, {});
    const [scope, merge] = resources.tagsOperations.updateAtScope.mock.calls[0] as unknown as [
      string,
      { operation: string; properties: { tags: Record<string, string> } },
    ];
    expect(scope).toBe(VM_WEB);
    expect(merge.operation).toBe("Merge");
    expect(Object.keys(merge.properties.tags).sort()).toEqual([
      "cost-intel",
      "tagged-at",
      "tagged-by",
    ]);

    const labelled = { ...vm, ...out.resourcePatch } as ResourceSnapshot;
    await adapter.rollback("label_resource", labelled, out.stateBefore);
    const [, del] = resources.tagsOperations.updateAtScope.mock.calls[1] as unknown as [
      string,
      { operation: string; properties: { tags: Record<string, string> } },
    ];
    expect(del.operation).toBe("Delete");
    expect(Object.keys(del.properties.tags).sort()).toEqual([
      "cost-intel",
      "tagged-at",
      "tagged-by",
    ]);
  });
});

describe("createAdapter for Azure", () => {
  it("builds a live Azure adapter", () => {
    const adapter = createAdapter(
      {
        provider: "azure",
        externalId: "0000-sub",
        defaultRegion: null,
        credentialsRef: "tenant-1",
      },
      "live",
    );
    expect(adapter).toBeInstanceOf(AzureAdapter);
    expect(adapter.provider).toBe("azure");
  });
});
