/**
 * What each action does to Tesseract's record of a resource, independent of
 * the provider call. Live adapters call the provider and then apply the same
 * patch; the demo adapter only applies the patch.
 */
import type { ActionType } from "@tesseract/shared";
import {
  type ActionOutcome,
  type ActionParams,
  REVIEW_LABEL_KEYS,
  type ResourcePatch,
  type ResourceSnapshot,
  reviewLabels,
  UnsupportedActionError,
} from "./types";

export const DEFAULT_MAX_INSTANCES = 5;

const label = (r: ResourceSnapshot) => r.name || r.externalId;
const money = (n: number) => `$${(n * 730).toFixed(2)}/mo`;

export function captureState(r: ResourceSnapshot): Record<string, unknown> {
  return {
    status: r.status,
    hourlyCost: r.hourlyCost,
    tags: r.tags,
    maxInstanceCount: r.metadata.maxInstanceCount ?? null,
  };
}

export function plannedChange(
  actionType: ActionType,
  r: ResourceSnapshot,
  params: ActionParams,
  now: Date = new Date(),
): Omit<ActionOutcome, "success"> {
  const stateBefore = captureState(r);
  const base = { stateBefore, costBeforeHourly: r.hourlyCost };

  switch (actionType) {
    case "stop_instance": {
      if (r.resourceType !== "compute")
        throw new UnsupportedActionError(actionType, r.resourceType);
      return {
        ...base,
        costAfterHourly: 0,
        resourcePatch: { status: "STOPPED", hourlyCost: 0 },
        message: `Stopped idle VM ${label(r)} (${r.instanceType ?? "unknown"}), saving ${money(r.hourlyCost)}`,
        details: { instanceName: label(r), machineType: r.instanceType, zone: r.region },
      };
    }
    case "cap_instances": {
      if (r.resourceType !== "cloud_function")
        throw new UnsupportedActionError(actionType, r.resourceType);
      const max = params.maxInstances ?? DEFAULT_MAX_INSTANCES;
      return {
        ...base,
        costAfterHourly: r.hourlyCost,
        resourcePatch: { metadata: { ...r.metadata, maxInstanceCount: max } },
        message: `Capped ${label(r)} to at most ${max} instances`,
        details: {
          functionName: label(r),
          maxInstancesSet: max,
          previousMaxInstances: r.metadata.maxInstanceCount ?? "unlimited",
        },
      };
    }
    case "delete_disk": {
      if (r.resourceType !== "disk") throw new UnsupportedActionError(actionType, r.resourceType);
      return {
        ...base,
        costAfterHourly: 0,
        resourcePatch: { status: "DELETED", hourlyCost: 0 },
        message: `Deleted unattached disk ${label(r)} (${String(r.metadata.sizeGb ?? "?")} GB), saving ${money(r.hourlyCost)}`,
        details: {
          diskName: label(r),
          sizeGb: r.metadata.sizeGb,
          diskType: r.metadata.diskType,
          zone: r.region,
        },
      };
    }
    case "label_resource": {
      const labels = { ...r.tags, ...reviewLabels(now), ...params.labels };
      return {
        ...base,
        costAfterHourly: r.hourlyCost,
        resourcePatch: { tags: labels },
        message: `Labelled ${label(r)} for review`,
        details: { resourceName: label(r), labelsApplied: labels },
      };
    }
  }
}

export function withoutReviewLabels(tags: Record<string, string>): Record<string, string> {
  const out = { ...tags };
  for (const k of REVIEW_LABEL_KEYS) delete out[k];
  return out;
}

export function rollbackPatch(
  actionType: ActionType,
  r: ResourceSnapshot,
  stateBefore: Record<string, unknown>,
): { patch: ResourcePatch; message: string } {
  switch (actionType) {
    case "stop_instance":
      return {
        patch: {
          status: typeof stateBefore.status === "string" ? stateBefore.status : "RUNNING",
          hourlyCost: typeof stateBefore.hourlyCost === "number" ? stateBefore.hourlyCost : 0,
        },
        message: `Restarted VM ${label(r)}`,
      };
    case "cap_instances": {
      const prev = stateBefore.maxInstanceCount;
      const metadata = { ...r.metadata };
      if (typeof prev === "number") metadata.maxInstanceCount = prev;
      else delete metadata.maxInstanceCount;
      return {
        patch: { metadata },
        message: `Restored ${label(r)} max instances to ${typeof prev === "number" ? prev : "unlimited"}`,
      };
    }
    case "label_resource":
      // Remove only Tesseract's labels; anyone may have changed the others since.
      return {
        patch: { tags: withoutReviewLabels(r.tags) },
        message: `Removed review labels from ${label(r)}`,
      };
    case "delete_disk":
      throw new Error("delete_disk cannot be rolled back; restore the disk from its snapshot");
  }
}
