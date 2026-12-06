/**
 * Demo adapter: a deterministic, credential-free "cloud" for development,
 * tests and demos. Replaces the legacy `isDemoResource()` id-prefix checks.
 *
 * - The first inventory seeds a small fleet (idle and busy VMs, a production
 *   VM, a do-not-terminate VM, a function, attached and orphan disks, a bucket).
 *   After that, CloudSnip's stored rows *are* the cloud: actions only patch them.
 * - Metrics are generated from each resource's `metadata.demoProfile` with
 *   seeded noise, so the same time range always yields the same values.
 */
import type { ActionType } from "@cloudsnip/shared";
import { plannedChange, rollbackPatch } from "./changes";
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

export type DemoProfile = "idle" | "busy" | "steady" | "function" | "none";

const STEP_MS = 5 * 60_000;

/** Deterministic 0..1 noise for (key, bucket). FNV-1a hash. */
export function noise(key: string, bucket: number): number {
  let h = 0x811c9dc5;
  const s = `${key}:${bucket}`;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return ((h >>> 0) % 10_000) / 10_000;
}

function vm(
  prefix: string,
  name: string,
  machineType: string,
  tags: Record<string, string>,
  profile: DemoProfile,
): DiscoveredResource {
  return {
    externalId: `${prefix}/vm/${name}`,
    resourceType: "compute",
    name,
    status: "RUNNING",
    region: "us-central1-a",
    tags,
    hourlyCost: gcpInstanceHourlyCost(machineType),
    instanceType: machineType,
    metadata: { machineType, zone: "us-central1-a", demoProfile: profile },
  };
}

function disk(
  prefix: string,
  name: string,
  sizeGb: number,
  diskType: string,
  attached: boolean,
  tags: Record<string, string>,
): DiscoveredResource {
  return {
    externalId: `${prefix}/disk/${name}`,
    resourceType: "disk",
    name,
    status: attached ? "attached" : "unattached",
    region: "us-central1-a",
    tags,
    hourlyCost: gcpDiskHourlyCost(sizeGb, diskType),
    instanceType: null,
    metadata: { sizeGb, diskType, zone: "us-central1-a", demoProfile: "none" },
  };
}

export function demoFleet(prefix: string): DiscoveredResource[] {
  return [
    vm(prefix, "web-1", "n1-standard-4", { env: "production", team: "web" }, "busy"),
    vm(prefix, "api-1", "e2-medium", { env: "staging", team: "api" }, "steady"),
    vm(prefix, "batch-1", "e2-standard-4", { env: "dev", team: "data" }, "idle"),
    vm(prefix, "legacy-1", "n1-standard-2", { env: "dev", "do-not-terminate": "true" }, "idle"),
    {
      externalId: `${prefix}/fn/thumbnailer`,
      resourceType: "cloud_function",
      name: "thumbnailer",
      status: "active",
      region: "us-central1",
      tags: { env: "dev", team: "media" },
      hourlyCost: 0.02,
      instanceType: null,
      metadata: { runtime: "nodejs22", maxInstanceCount: 100, demoProfile: "function" },
    },
    disk(prefix, "data-1", 100, "pd-ssd", true, { env: "production", team: "web" }),
    disk(prefix, "orphan-1", 200, "pd-standard", false, { env: "dev" }),
    {
      externalId: `${prefix}/bucket/assets`,
      resourceType: "gcs",
      name: "assets",
      status: "active",
      region: "us-central1",
      tags: { env: "production" },
      hourlyCost: 0.0035,
      instanceType: null,
      metadata: {
        storageClass: "STANDARD",
        publicAccessPrevention: "inherited",
        demoProfile: "none",
      },
    },
  ];
}

function profileOf(r: DiscoveredResource): DemoProfile {
  const p = r.metadata.demoProfile;
  if (p === "idle" || p === "busy" || p === "steady" || p === "function" || p === "none") return p;
  if (r.resourceType === "compute") return "steady";
  if (r.resourceType === "cloud_function") return "function";
  return "none";
}

export class DemoAdapter implements CloudAdapter {
  readonly provider = "gcp" as const;
  readonly mode = "demo" as const;

  /** @param accountExternalId prefixes every seeded resource id. */
  constructor(private readonly accountExternalId: string) {}

  async listResources(known: ResourceSnapshot[]): Promise<DiscoveredResource[]> {
    if (known.length > 0) return known.map((r) => ({ ...r }));
    return demoFleet(this.accountExternalId);
  }

  async collectMetrics(
    resources: DiscoveredResource[],
    since: Date,
    until: Date,
  ): Promise<CollectedMetric[]> {
    const out: CollectedMetric[] = [];
    // `since` is exclusive so back-to-back windows never produce the same bucket twice.
    const first = Math.floor(since.getTime() / STEP_MS) + 1;
    const last = Math.floor(until.getTime() / STEP_MS);
    for (const r of resources) {
      const profile = profileOf(r);
      const running = ["RUNNING", "ACTIVE"].includes(r.status.toUpperCase());
      if (!running || profile === "none") continue;
      for (let b = first; b <= last; b++) {
        const time = new Date(b * STEP_MS);
        const n = noise(r.externalId, b);
        const push = (metricName: string, value: number, unit: string) =>
          out.push({ externalId: r.externalId, time, metricName, value, unit });
        if (profile === "function") {
          push(METRIC.invocations, Math.round(80 + 40 * n), "Count");
          push(METRIC.duration, 120 + 60 * n, "Milliseconds");
          continue;
        }
        const cpu =
          profile === "idle" ? 0.5 + 2 * n : profile === "busy" ? 55 + 25 * n : 20 + 15 * n;
        const net = profile === "idle" ? 2_000 : profile === "busy" ? 4e6 : 8e5;
        push(METRIC.cpu, cpu, "Percent");
        push(METRIC.networkIn, net * (0.8 + 0.4 * n), "Bytes");
        push(METRIC.networkOut, net * 0.6 * (0.8 + 0.4 * noise(r.externalId, -b)), "Bytes");
      }
    }
    return out;
  }

  async snapshotDisk(r: ResourceSnapshot): Promise<SnapshotResult> {
    const snapshotId = `${r.name}-snap-${Date.now()}`;
    return { snapshotId, details: { mode: "demo", sourceDisk: r.externalId } };
  }

  async execute(
    actionType: ActionType,
    r: ResourceSnapshot,
    params: ActionParams,
  ): Promise<ActionOutcome> {
    const change = plannedChange(actionType, r, params);
    return { ...change, success: true, details: { ...change.details, mode: "demo" } };
  }

  async rollback(
    actionType: ActionType,
    r: ResourceSnapshot,
    stateBefore: Record<string, unknown>,
  ): Promise<RollbackOutcome> {
    const { patch, message } = rollbackPatch(actionType, r, stateBefore);
    return { resourcePatch: patch, message: `${message} (demo)` };
  }
}
