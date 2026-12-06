import type { ActionType, CloudProvider, ResourceType } from "@cloudsnip/shared";

/** A resource as a provider reports it. `externalId` is the provider's id. */
export interface DiscoveredResource {
  externalId: string;
  resourceType: ResourceType;
  name: string;
  status: string;
  region: string | null;
  tags: Record<string, string>;
  hourlyCost: number;
  instanceType: string | null;
  metadata: Record<string, unknown>;
}

/** What an adapter needs to act on a resource: the stored row's relevant fields. */
export type ResourceSnapshot = DiscoveredResource;

/** Metric names stored in `metrics.metric_name` (same names as the legacy collectors). */
export const METRIC = {
  cpu: "cpuutilization",
  networkIn: "networkin",
  networkOut: "networkout",
  invocations: "invocations",
  duration: "duration",
  memory: "memory_usage",
} as const;

export interface CollectedMetric {
  externalId: string;
  time: Date;
  metricName: string;
  value: number;
  unit: string;
}

export interface ActionParams {
  /** cap_instances: the new max instance count. */
  maxInstances?: number;
  /** label_resource: labels to add. */
  labels?: Record<string, string>;
}

/** Resource fields an action changed, written back to the `resources` row. */
export interface ResourcePatch {
  status?: string;
  hourlyCost?: number;
  tags?: Record<string, string>;
  metadata?: Record<string, unknown>;
}

export interface ActionOutcome {
  success: boolean;
  message: string;
  details: Record<string, unknown>;
  /** Persisted in `actions.state_before`; the input to rollback. */
  stateBefore: Record<string, unknown>;
  resourcePatch: ResourcePatch;
  costBeforeHourly: number;
  costAfterHourly: number;
}

export interface RollbackOutcome {
  message: string;
  resourcePatch: ResourcePatch;
}

export interface SnapshotResult {
  snapshotId: string;
  details: Record<string, unknown>;
}

export interface CloudAdapter {
  readonly provider: CloudProvider;
  /** "demo" adapters change only CloudSnip's own records, never a real cloud. */
  readonly mode: "live" | "demo";
  /**
   * Inventory. `known` holds the resources already stored for the account;
   * live adapters ignore it, the demo adapter treats it as its cloud.
   */
  listResources(known: ResourceSnapshot[]): Promise<DiscoveredResource[]>;
  collectMetrics(
    resources: DiscoveredResource[],
    since: Date,
    until: Date,
  ): Promise<CollectedMetric[]>;
  /** Snapshot a disk before an irreversible change. Throws when it can't. */
  snapshotDisk(resource: ResourceSnapshot): Promise<SnapshotResult>;
  execute(
    actionType: ActionType,
    resource: ResourceSnapshot,
    params: ActionParams,
  ): Promise<ActionOutcome>;
  rollback(
    actionType: ActionType,
    resource: ResourceSnapshot,
    stateBefore: Record<string, unknown>,
  ): Promise<RollbackOutcome>;
}

/** Labels CloudSnip adds when it marks a resource for review; removed on rollback. */
export const REVIEW_LABEL_KEYS = ["cost-intel", "tagged-by", "tagged-at"] as const;

export function reviewLabels(now: Date = new Date()): Record<string, string> {
  return {
    "cost-intel": "needs-review",
    "tagged-by": "cloudsnip",
    "tagged-at": now.toISOString().slice(0, 10),
  };
}

export class UnsupportedActionError extends Error {
  constructor(actionType: ActionType, resourceType: ResourceType) {
    super(`${actionType} isn't supported on ${resourceType} resources`);
    this.name = "UnsupportedActionError";
  }
}
