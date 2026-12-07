/**
 * Live Azure adapter: virtual machines, managed disks, function apps and
 * storage accounts in one subscription.
 *
 * Credentials: DefaultAzureCredential (workload identity, managed identity,
 * AZURE_CLIENT_ID/SECRET/TENANT_ID, Azure CLI). `tenantId` pins the token to
 * the customer's tenant when the identity spans several.
 *
 * Resource types map onto Tesseract's: VM → compute, function app →
 * cloud_function, managed disk → disk, storage account → gcs (object
 * storage). "Stop" deallocates, which is what stops compute billing; "max
 * instances" is the function app's scale-out limit. External ids are full
 * ARM resource ids. SDKs load lazily so demo mode never pulls them in.
 */
import type { WebSiteManagementClient } from "@azure/arm-appservice";
import type { ComputeManagementClient } from "@azure/arm-compute";
import type { MonitorClient } from "@azure/arm-monitor";
import type { ResourceManagementClient } from "@azure/arm-resources";
import type { StorageManagementClient } from "@azure/arm-storage";
import type { ActionType } from "@tesseract/shared";
import { plannedChange, rollbackPatch } from "./changes";
import { azureDiskHourlyCost, azureVmHourlyCost } from "./pricing";
import {
  type ActionOutcome,
  type ActionParams,
  type CloudAdapter,
  type CollectedMetric,
  type DiscoveredResource,
  METRIC,
  REVIEW_LABEL_KEYS,
  type ResourceSnapshot,
  type RollbackOutcome,
  type SnapshotResult,
} from "./types";
import { allInventory, mapLimit, snapshotName } from "./util";

export interface AzureClients {
  compute: ComputeManagementClient;
  web: WebSiteManagementClient;
  storage: StorageManagementClient;
  monitor: MonitorClient;
  resources: ResourceManagementClient;
}

export interface AzureAdapterOptions {
  subscriptionId: string;
  /** Customer tenant to request tokens for. */
  tenantId?: string;
  /** Pre-built clients (tests). */
  clients?: AzureClients;
}

const PERIOD_S = 300;

/** "/subscriptions/x/resourceGroups/rg/providers/…" → "rg". */
export function resourceGroupOf(id: string): string {
  const match = /\/resourceGroups\/([^/]+)/i.exec(id);
  if (!match?.[1]) throw new Error(`No resource group in Azure resource id ${id}`);
  return match[1];
}

/** Azure power states → the upper-case VM states Tesseract stores. */
export function azurePowerState(code: string | undefined): string {
  switch (code?.replace(/^PowerState\//i, "").toLowerCase()) {
    case "running":
      return "RUNNING";
    case "deallocated":
      return "STOPPED";
    case "deallocating":
    case "stopping":
      return "STOPPING";
    case "starting":
      return "STARTING";
    // Shut down from inside the OS: still allocated, still billed.
    case "stopped":
      return "POWERED_OFF";
    default:
      return "UNKNOWN";
  }
}

const BILLED_VM_STATES = new Set(["RUNNING", "STARTING", "STOPPING", "POWERED_OFF"]);

const tagsOf = (t: Record<string, string> | undefined): Record<string, string> => ({ ...t });

/** Monitor metric → Tesseract metric. Totals per 5 minutes become bytes per second. */
const VM_METRICS = {
  "Percentage CPU": { name: METRIC.cpu, unit: "Percent", agg: "average", scale: 1 },
  "Network In Total": {
    name: METRIC.networkIn,
    unit: "Bytes/s",
    agg: "total",
    scale: 1 / PERIOD_S,
  },
  "Network Out Total": {
    name: METRIC.networkOut,
    unit: "Bytes/s",
    agg: "total",
    scale: 1 / PERIOD_S,
  },
} as const;
const FUNCTION_METRICS = {
  FunctionExecutionCount: { name: METRIC.invocations, unit: "Count", agg: "total", scale: 1 },
} as const;
type MetricSpec = { name: string; unit: string; agg: "average" | "total"; scale: number };

export class AzureAdapter implements CloudAdapter {
  readonly provider = "azure" as const;
  readonly mode = "live" as const;
  private clientsPromise: Promise<AzureClients> | null = null;

  constructor(private readonly opts: AzureAdapterOptions) {}

  private clients(): Promise<AzureClients> {
    if (this.opts.clients) return Promise.resolve(this.opts.clients);
    this.clientsPromise ??= (async () => {
      const [identity, compute, web, storage, monitor, resources] = await Promise.all([
        import("@azure/identity"),
        import("@azure/arm-compute"),
        import("@azure/arm-appservice"),
        import("@azure/arm-storage"),
        import("@azure/arm-monitor"),
        import("@azure/arm-resources"),
      ]);
      const credential = new identity.DefaultAzureCredential(
        this.opts.tenantId ? { tenantId: this.opts.tenantId } : {},
      );
      const sub = this.opts.subscriptionId;
      return {
        compute: new compute.ComputeManagementClient(credential, sub),
        web: new web.WebSiteManagementClient(credential, sub),
        storage: new storage.StorageManagementClient(credential, sub),
        monitor: new monitor.MonitorClient(credential, sub),
        resources: new resources.ResourceManagementClient(credential, sub),
      };
    })();
    return this.clientsPromise;
  }

  // ─── Inventory ──────────────────────────────────────────────────────────────

  async listResources(): Promise<DiscoveredResource[]> {
    return allInventory("Azure", [
      this.listVms(),
      this.listDisks(),
      this.listFunctionApps(),
      this.listStorageAccounts(),
    ]);
  }

  private async listVms(): Promise<DiscoveredResource[]> {
    const { compute } = await this.clients();
    const out: DiscoveredResource[] = [];
    // statusOnly adds the instance view, which carries the power state.
    for await (const vm of compute.virtualMachines.listAll({ statusOnly: "true" })) {
      if (!vm.id) continue;
      const power = vm.instanceView?.statuses?.find((s) => s.code?.startsWith("PowerState/"));
      const status = azurePowerState(power?.code);
      const vmSize = vm.hardwareProfile?.vmSize ?? "unknown";
      out.push({
        externalId: vm.id,
        resourceType: "compute",
        name: vm.name ?? vm.id,
        status,
        region: vm.location ?? null,
        tags: tagsOf(vm.tags),
        hourlyCost: BILLED_VM_STATES.has(status) ? azureVmHourlyCost(vmSize) : 0,
        instanceType: vmSize,
        metadata: {
          resourceGroup: resourceGroupOf(vm.id),
          zones: vm.zones,
          osType: vm.storageProfile?.osDisk?.osType,
          priority: vm.priority,
        },
      });
    }
    return out;
  }

  private async listDisks(): Promise<DiscoveredResource[]> {
    const { compute } = await this.clients();
    const out: DiscoveredResource[] = [];
    for await (const d of compute.disks.list()) {
      if (!d.id) continue;
      const sizeGb = d.diskSizeGB ?? 0;
      const diskType = d.sku?.name ?? "Standard_LRS";
      const state = d.diskState ?? "Unknown";
      out.push({
        externalId: d.id,
        resourceType: "disk",
        name: d.name ?? d.id,
        status: d.managedBy
          ? "attached"
          : state === "Unattached"
            ? "unattached"
            : state.toLowerCase(),
        region: d.location ?? null,
        tags: tagsOf(d.tags),
        hourlyCost: azureDiskHourlyCost(sizeGb, diskType),
        instanceType: null,
        metadata: {
          resourceGroup: resourceGroupOf(d.id),
          sizeGb,
          diskType,
          diskState: state,
          users: d.managedBy ? [d.managedBy] : [],
          zones: d.zones,
        },
      });
    }
    return out;
  }

  private async listFunctionApps(): Promise<DiscoveredResource[]> {
    const { web } = await this.clients();
    const out: DiscoveredResource[] = [];
    for await (const site of web.webApps.list()) {
      if (!site.id || !(site.kind ?? "").toLowerCase().includes("functionapp")) continue;
      out.push({
        externalId: site.id,
        resourceType: "cloud_function",
        name: site.name ?? site.id,
        // Lower-case like the other adapters' functions ("active").
        status:
          (site.state ?? "Running") === "Running" ? "active" : String(site.state).toLowerCase(),
        region: site.location ?? null,
        tags: tagsOf(site.tags),
        hourlyCost: 0,
        instanceType: null,
        metadata: {
          resourceGroup: resourceGroupOf(site.id),
          kind: site.kind,
          serverFarmId: site.serverFarmId,
        },
      });
    }
    return out;
  }

  private async listStorageAccounts(): Promise<DiscoveredResource[]> {
    const { storage } = await this.clients();
    const out: DiscoveredResource[] = [];
    for await (const a of storage.storageAccounts.list()) {
      if (!a.id) continue;
      out.push({
        externalId: a.id,
        resourceType: "gcs",
        name: a.name ?? a.id,
        status: "active",
        region: a.location ?? null,
        tags: tagsOf(a.tags),
        hourlyCost: 0,
        instanceType: null,
        metadata: {
          resourceGroup: resourceGroupOf(a.id),
          sku: a.sku?.name,
          kind: a.kind,
          accessTier: a.accessTier,
          allowBlobPublicAccess: a.allowBlobPublicAccess,
        },
      });
    }
    return out;
  }

  // ─── Metrics ────────────────────────────────────────────────────────────────

  async collectMetrics(
    resources: DiscoveredResource[],
    since: Date,
    until: Date,
  ): Promise<CollectedMetric[]> {
    const targets = resources.flatMap((r) => {
      if (r.resourceType === "compute" && r.status === "RUNNING")
        return [{ r, specs: VM_METRICS as Record<string, MetricSpec> }];
      if (r.resourceType === "cloud_function" && r.status === "active")
        return [{ r, specs: FUNCTION_METRICS as Record<string, MetricSpec> }];
      return [];
    });
    if (targets.length === 0) return [];
    const { monitor } = await this.clients();
    const timespan = `${since.toISOString()}/${until.toISOString()}`;
    // Azure Monitor reads one resource per request; keep a few in flight.
    const perResource = await mapLimit(targets, 8, async ({ r, specs }) => {
      const res = await monitor.metrics.list(r.externalId, {
        timespan,
        interval: "PT5M",
        metricnames: Object.keys(specs).join(","),
        aggregation: "average,total",
      });
      const out: CollectedMetric[] = [];
      for (const metric of res.value ?? []) {
        const spec = specs[metric.name?.value ?? ""];
        if (!spec) continue;
        for (const series of metric.timeseries ?? []) {
          for (const point of series.data ?? []) {
            const raw = point[spec.agg];
            if (raw === undefined || !Number.isFinite(raw)) continue;
            out.push({
              externalId: r.externalId,
              time: new Date(point.timeStamp),
              metricName: spec.name,
              value: raw * spec.scale,
              unit: spec.unit,
            });
          }
        }
      }
      return out;
    });
    return perResource.flat();
  }

  // ─── Actions ────────────────────────────────────────────────────────────────

  async snapshotDisk(r: ResourceSnapshot): Promise<SnapshotResult> {
    const { compute } = await this.clients();
    const resourceGroup = resourceGroupOf(r.externalId);
    const name = snapshotName(r.name);
    if (!r.region) throw new Error(`Disk ${r.externalId} has no location to snapshot into`);
    // Awaiting the poller waits for the copy to finish before the delete runs.
    const snap = await compute.snapshots.createOrUpdate(resourceGroup, name, {
      location: r.region,
      incremental: true,
      creationData: { createOption: "Copy", sourceResourceId: r.externalId },
      tags: { "created-by": "tesseract", "source-disk": r.name.slice(0, 256) },
    });
    return {
      snapshotId: snap.id ?? name,
      details: { resourceGroup, sourceDisk: r.externalId },
    };
  }

  async execute(
    actionType: ActionType,
    r: ResourceSnapshot,
    params: ActionParams,
  ): Promise<ActionOutcome> {
    plannedChange(actionType, r, params); // validates the resource type before any call
    const c = await this.clients();
    const resourceGroup = resourceGroupOf(r.externalId);
    let target = r;
    if (actionType === "cap_instances") {
      // Record the live limit, not a stale stored one, so rollback restores it.
      const config = await c.web.webApps.getConfiguration(resourceGroup, r.name);
      const metadata = { ...r.metadata };
      if (typeof config.functionAppScaleLimit === "number")
        metadata.maxInstanceCount = config.functionAppScaleLimit;
      else delete metadata.maxInstanceCount;
      target = { ...r, metadata };
    }
    const change = plannedChange(actionType, target, params);

    switch (actionType) {
      case "stop_instance":
        // Deallocate, not power off: a powered-off VM is still billed.
        await c.compute.virtualMachines.deallocate(resourceGroup, r.name);
        break;
      case "cap_instances":
        await c.web.webApps.updateConfiguration(resourceGroup, r.name, {
          functionAppScaleLimit: Number(change.resourcePatch.metadata?.maxInstanceCount),
        });
        break;
      case "delete_disk":
        await c.compute.disks.delete(resourceGroup, r.name);
        break;
      case "label_resource": {
        const next = change.resourcePatch.tags ?? {};
        const added = Object.fromEntries(Object.entries(next).filter(([k, v]) => r.tags[k] !== v));
        if (Object.keys(added).length > 0) {
          await c.resources.tagsOperations.updateAtScope(r.externalId, {
            operation: "Merge",
            properties: { tags: added },
          });
        }
        break;
      }
    }
    return { ...change, success: true, details: { ...change.details, resourceGroup } };
  }

  async rollback(
    actionType: ActionType,
    r: ResourceSnapshot,
    stateBefore: Record<string, unknown>,
  ): Promise<RollbackOutcome> {
    const { patch, message } = rollbackPatch(actionType, r, stateBefore);
    const c = await this.clients();
    const resourceGroup = resourceGroupOf(r.externalId);
    switch (actionType) {
      case "stop_instance":
        await c.compute.virtualMachines.start(resourceGroup, r.name);
        break;
      case "cap_instances": {
        const prev = stateBefore.maxInstanceCount;
        await c.web.webApps.updateConfiguration(resourceGroup, r.name, {
          // 0 clears the limit (back to the plan's default).
          functionAppScaleLimit: typeof prev === "number" ? prev : 0,
        });
        break;
      }
      case "label_resource": {
        // Delete takes name/value pairs; only Tesseract's keys are removed.
        const review = Object.fromEntries(
          REVIEW_LABEL_KEYS.filter((k) => k in r.tags).map((k) => [k, r.tags[k]!]),
        );
        if (Object.keys(review).length > 0) {
          await c.resources.tagsOperations.updateAtScope(r.externalId, {
            operation: "Delete",
            properties: { tags: review },
          });
        }
        break;
      }
      case "delete_disk":
        break; // rollbackPatch already threw
    }
    return { resourcePatch: patch, message };
  }
}
