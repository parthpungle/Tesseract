/**
 * Live GCP adapter. Ported from server/src/collectors/* and
 * server/src/optimizer/actions/*.
 *
 * Credentials come from Application Default Credentials (Workload Identity
 * on Cloud Run, GOOGLE_APPLICATION_CREDENTIALS locally). SDKs load lazily so
 * demo mode and tests never pull in gRPC.
 *
 * Long-running operations are awaited before returning, so a disk snapshot
 * is complete before the delete starts.
 */
import type { ActionType } from "@tesseract/shared";
import { plannedChange, rollbackPatch, withoutReviewLabels } from "./changes";
import { gcpDiskHourlyCost, gcpInstanceHourlyCost } from "./pricing";
import {
  type ActionOutcome,
  type ActionParams,
  type CloudAdapter,
  type CollectedMetric,
  type DiscoveredResource,
  METRIC,
  type ResourceSnapshot,
  type RollbackOutcome,
  type SnapshotResult,
} from "./types";

export interface GcpAdapterOptions {
  projectId: string;
  /** Region for Cloud Functions listing (legacy listed one region). */
  region: string;
}

type Compute = typeof import("@google-cloud/compute");
type Clients = {
  instances: InstanceType<Compute["InstancesClient"]>;
  disks: InstanceType<Compute["DisksClient"]>;
  functions: InstanceType<typeof import("@google-cloud/functions")["v2"]["FunctionServiceClient"]>;
  monitoring: InstanceType<typeof import("@google-cloud/monitoring")["MetricServiceClient"]>;
  storage: InstanceType<typeof import("@google-cloud/storage")["Storage"]>;
};

const last = (path: string | null | undefined) => (path ?? "").split("/").pop() ?? "";
const labelsOf = (l: unknown): Record<string, string> =>
  l && typeof l === "object" ? { ...(l as Record<string, string>) } : {};

/** Await a compute/functions long-running operation if the SDK returned one. */
async function done(op: unknown): Promise<void> {
  const maybe = op as { promise?: () => Promise<unknown> } | undefined;
  if (maybe && typeof maybe.promise === "function") await maybe.promise();
}

export class GcpAdapter implements CloudAdapter {
  readonly provider = "gcp" as const;
  readonly mode = "live" as const;
  private clientsPromise: Promise<Clients> | null = null;

  constructor(private readonly opts: GcpAdapterOptions) {}

  private clients(): Promise<Clients> {
    this.clientsPromise ??= (async () => {
      const [compute, functions, monitoring, storage] = await Promise.all([
        import("@google-cloud/compute"),
        import("@google-cloud/functions"),
        import("@google-cloud/monitoring"),
        import("@google-cloud/storage"),
      ]);
      return {
        instances: new compute.InstancesClient(),
        disks: new compute.DisksClient(),
        functions: new functions.v2.FunctionServiceClient(),
        monitoring: new monitoring.MetricServiceClient(),
        storage: new storage.Storage({ projectId: this.opts.projectId }),
      };
    })();
    return this.clientsPromise;
  }

  // ─── Inventory ──────────────────────────────────────────────────────────────

  async listResources(): Promise<DiscoveredResource[]> {
    const parts = await Promise.allSettled([
      this.listInstances(),
      this.listFunctions(),
      this.listDisks(),
      this.listBuckets(),
    ]);
    const failed = parts.filter((p) => p.status === "rejected");
    // Partial inventory would make missing resources look deleted: fail the run instead.
    if (failed.length > 0) {
      throw new AggregateError(
        failed.map((f) => (f as PromiseRejectedResult).reason),
        "GCP inventory failed",
      );
    }
    return parts.flatMap((p) => (p.status === "fulfilled" ? p.value : []));
  }

  private async listInstances(): Promise<DiscoveredResource[]> {
    const { instances } = await this.clients();
    const out: DiscoveredResource[] = [];
    for await (const [zonePath, scoped] of instances.aggregatedListAsync({
      project: this.opts.projectId,
    })) {
      for (const i of scoped.instances ?? []) {
        const machineType = last(i.machineType) || "unknown";
        const status = i.status ?? "UNKNOWN";
        const zone = last(zonePath);
        out.push({
          externalId: String(i.id ?? i.name),
          resourceType: "compute",
          name: i.name ?? "",
          status,
          region: zone,
          tags: labelsOf(i.labels),
          hourlyCost: status === "RUNNING" ? gcpInstanceHourlyCost(machineType) : 0,
          instanceType: machineType,
          metadata: {
            machineType,
            zone,
            selfLink: i.selfLink,
            creationTimestamp: i.creationTimestamp,
            labelFingerprint: i.labelFingerprint,
          },
        });
      }
    }
    return out;
  }

  private async listFunctions(): Promise<DiscoveredResource[]> {
    const { functions } = await this.clients();
    const [fns] = await functions.listFunctions({
      parent: `projects/${this.opts.projectId}/locations/${this.opts.region}`,
    });
    return fns.map((f) => ({
      externalId: last(f.name),
      resourceType: "cloud_function" as const,
      name: last(f.name),
      // Lower-case like the legacy collector ("active"), which stored data and the API expect.
      status: String(f.state ?? "ACTIVE").toLowerCase(),
      region: this.opts.region,
      tags: labelsOf(f.labels),
      hourlyCost: 0,
      instanceType: null,
      metadata: {
        fullName: f.name,
        runtime: f.buildConfig?.runtime,
        availableMemory: f.serviceConfig?.availableMemory,
        maxInstanceCount: f.serviceConfig?.maxInstanceCount ?? undefined,
      },
    }));
  }

  private async listDisks(): Promise<DiscoveredResource[]> {
    const { disks } = await this.clients();
    const out: DiscoveredResource[] = [];
    for await (const [zonePath, scoped] of disks.aggregatedListAsync({
      project: this.opts.projectId,
    })) {
      for (const d of scoped.disks ?? []) {
        const sizeGb = Number(d.sizeGb ?? 0);
        const diskType = last(d.type) || "pd-standard";
        const zone = last(zonePath);
        out.push({
          externalId: String(d.id ?? d.name),
          resourceType: "disk",
          name: d.name ?? "",
          status: (d.users ?? []).length > 0 ? "attached" : "unattached",
          region: zone,
          tags: labelsOf(d.labels),
          hourlyCost: gcpDiskHourlyCost(sizeGb, diskType),
          instanceType: null,
          metadata: {
            sizeGb,
            diskType,
            zone,
            diskStatus: d.status,
            users: d.users,
            labelFingerprint: d.labelFingerprint,
          },
        });
      }
    }
    return out;
  }

  private async listBuckets(): Promise<DiscoveredResource[]> {
    const { storage } = await this.clients();
    const [buckets] = await storage.getBuckets();
    return buckets.map((b) => ({
      externalId: b.name,
      resourceType: "gcs" as const,
      name: b.name,
      status: "active",
      region: (b.metadata.location as string | undefined)?.toLowerCase() ?? null,
      tags: labelsOf(b.metadata.labels),
      hourlyCost: 0,
      instanceType: null,
      metadata: {
        storageClass: b.metadata.storageClass,
        publicAccessPrevention: b.metadata.iamConfiguration?.publicAccessPrevention,
      },
    }));
  }

  // ─── Metrics ────────────────────────────────────────────────────────────────

  async collectMetrics(
    resources: DiscoveredResource[],
    since: Date,
    until: Date,
  ): Promise<CollectedMetric[]> {
    const vms = resources.filter((r) => r.resourceType === "compute" && r.status === "RUNNING");
    const fns = resources.filter((r) => r.resourceType === "cloud_function");
    const out: CollectedMetric[] = [];
    const specs = [
      ...(vms.length
        ? [
            {
              type: "compute.googleapis.com/instance/cpu/utilization",
              name: METRIC.cpu,
              unit: "Percent",
              scale: 100,
              aligner: 12,
            },
            {
              type: "compute.googleapis.com/instance/network/received_bytes_count",
              name: METRIC.networkIn,
              unit: "Bytes/s",
              scale: 1,
              aligner: 2,
            },
            {
              type: "compute.googleapis.com/instance/network/sent_bytes_count",
              name: METRIC.networkOut,
              unit: "Bytes/s",
              scale: 1,
              aligner: 2,
            },
          ].map((s) => ({ ...s, label: "instance_id", ids: vms.map((v) => v.externalId) }))
        : []),
      ...(fns.length
        ? [
            {
              type: "cloudfunctions.googleapis.com/function/execution_count",
              name: METRIC.invocations,
              unit: "Count",
              scale: 1,
              aligner: 14,
            },
          ].map((s) => ({ ...s, label: "function_name", ids: fns.map((f) => f.externalId) }))
        : []),
    ];
    const { monitoring } = await this.clients();
    for (const spec of specs) {
      // Monitoring filters cap out well below 100 OR clauses; batch the ids.
      for (let i = 0; i < spec.ids.length; i += 50) {
        const ids = spec.ids.slice(i, i + 50);
        const [series] = await monitoring.listTimeSeries({
          name: `projects/${this.opts.projectId}`,
          filter: `metric.type = "${spec.type}" AND (${ids.map((id) => `resource.labels.${spec.label} = "${id}"`).join(" OR ")})`,
          interval: {
            startTime: { seconds: Math.floor(since.getTime() / 1000) },
            endTime: { seconds: Math.floor(until.getTime() / 1000) },
          },
          // 2 = ALIGN_RATE (bytes/s), 12 = ALIGN_MEAN, 14 = ALIGN_SUM, over 5-minute buckets.
          aggregation: { alignmentPeriod: { seconds: 300 }, perSeriesAligner: spec.aligner },
        });
        for (const s of series) {
          const externalId = s.resource?.labels?.[spec.label];
          if (!externalId) continue;
          for (const p of s.points ?? []) {
            const secs = Number(p.interval?.endTime?.seconds ?? 0);
            const raw = p.value?.doubleValue ?? Number(p.value?.int64Value ?? Number.NaN);
            if (!secs || !Number.isFinite(raw)) continue;
            out.push({
              externalId,
              time: new Date(secs * 1000),
              metricName: spec.name,
              value: raw * spec.scale,
              unit: spec.unit,
            });
          }
        }
      }
    }
    return out;
  }

  // ─── Actions ────────────────────────────────────────────────────────────────

  async snapshotDisk(r: ResourceSnapshot): Promise<SnapshotResult> {
    const { disks } = await this.clients();
    const zone = String(r.metadata.zone ?? r.region);
    const snapshotName = `${r.name}-tesseract-${Date.now()}`.slice(0, 63).toLowerCase();
    const [op] = await disks.createSnapshot({
      project: this.opts.projectId,
      zone,
      disk: r.name,
      snapshotResource: {
        name: snapshotName,
        labels: { "created-by": "tesseract", "source-disk": r.name.slice(0, 63) },
      },
    });
    await done(op);
    return { snapshotId: snapshotName, details: { zone, sourceDisk: r.name } };
  }

  async execute(
    actionType: ActionType,
    r: ResourceSnapshot,
    params: ActionParams,
  ): Promise<ActionOutcome> {
    const change = plannedChange(actionType, r, params);
    const c = await this.clients();
    const zone = String(r.metadata.zone ?? r.region);
    const project = this.opts.projectId;

    switch (actionType) {
      case "stop_instance": {
        const [op] = await c.instances.stop({ project, zone, instance: r.name });
        await done(op);
        break;
      }
      case "cap_instances": {
        const [op] = await c.functions.updateFunction({
          function: {
            name: String(
              r.metadata.fullName ??
                `projects/${project}/locations/${this.opts.region}/functions/${r.name}`,
            ),
            serviceConfig: { maxInstanceCount: params.maxInstances ?? 5 },
          },
          updateMask: { paths: ["service_config.max_instance_count"] },
        });
        await done(op);
        break;
      }
      case "delete_disk": {
        const [op] = await c.disks.delete({ project, zone, disk: r.name });
        await done(op);
        break;
      }
      case "label_resource":
        await this.setLabels(r, change.resourcePatch.tags ?? r.tags);
        break;
    }
    return { ...change, success: true };
  }

  async rollback(
    actionType: ActionType,
    r: ResourceSnapshot,
    stateBefore: Record<string, unknown>,
  ): Promise<RollbackOutcome> {
    const { patch, message } = rollbackPatch(actionType, r, stateBefore);
    const c = await this.clients();
    const zone = String(r.metadata.zone ?? r.region);
    const project = this.opts.projectId;
    switch (actionType) {
      case "stop_instance": {
        const [op] = await c.instances.start({ project, zone, instance: r.name });
        await done(op);
        break;
      }
      case "cap_instances": {
        const prev = stateBefore.maxInstanceCount;
        const [op] = await c.functions.updateFunction({
          function: {
            name: String(
              r.metadata.fullName ??
                `projects/${project}/locations/${this.opts.region}/functions/${r.name}`,
            ),
            // 0 clears the limit (back to the platform default).
            serviceConfig: { maxInstanceCount: typeof prev === "number" ? prev : 0 },
          },
          updateMask: { paths: ["service_config.max_instance_count"] },
        });
        await done(op);
        break;
      }
      case "label_resource":
        await this.setLabels(r, withoutReviewLabels(r.tags));
        break;
      case "delete_disk":
        break; // rollbackPatch already threw
    }
    return { resourcePatch: patch, message };
  }

  /** setLabels replaces the whole label map and needs a fresh fingerprint. */
  private async setLabels(r: ResourceSnapshot, labels: Record<string, string>) {
    const c = await this.clients();
    const zone = String(r.metadata.zone ?? r.region);
    const project = this.opts.projectId;
    if (r.resourceType === "compute") {
      const [inst] = await c.instances.get({ project, zone, instance: r.name });
      const [op] = await c.instances.setLabels({
        project,
        zone,
        instance: r.name,
        instancesSetLabelsRequestResource: {
          labels,
          labelFingerprint: inst.labelFingerprint ?? "",
        },
      });
      await done(op);
    } else if (r.resourceType === "disk") {
      const [disk] = await c.disks.get({ project, zone, disk: r.name });
      const [op] = await c.disks.setLabels({
        project,
        zone,
        resource: r.name,
        zoneSetLabelsRequestResource: { labels, labelFingerprint: disk.labelFingerprint ?? "" },
      });
      await done(op);
    } else {
      throw new Error(`Labelling ${r.resourceType} resources isn't supported on GCP yet`);
    }
  }
}
