/**
 * List-price estimates used when billing export data isn't available.
 * Ported from server/src/collectors/{cloud-billing,resource-inventory}.ts.
 */
import type { ResourceType } from "@cloudsnip/shared";

export const GCP_HOURLY_PRICING: Record<string, number> = {
  "e2-micro": 0.00838,
  "e2-small": 0.01675,
  "e2-medium": 0.03351,
  "f1-micro": 0.0076,
  "n1-standard-1": 0.0475,
  "n1-standard-2": 0.095,
  "n1-standard-4": 0.19,
  "n2-standard-2": 0.0971,
  "n2-standard-4": 0.1942,
  "e2-standard-2": 0.06701,
  "e2-standard-4": 0.13402,
  "g1-small": 0.0257,
};

export const GCP_DISK_HOURLY_PER_GB: Record<string, number> = {
  "pd-standard": 0.04 / 730,
  "pd-ssd": 0.17 / 730,
  "pd-balanced": 0.1 / 730,
};

export const SERVICE_NAMES: Record<ResourceType, string> = {
  compute: "Compute Engine",
  cloud_function: "Cloud Functions",
  gcs: "Cloud Storage",
  disk: "Persistent Disk",
  cloud_sql: "Cloud SQL",
};

/** Unknown machine types fall back to the cheapest shared-core price, as before. */
export function gcpInstanceHourlyCost(machineType: string): number {
  return GCP_HOURLY_PRICING[machineType] ?? 0.0076;
}

export function gcpDiskHourlyCost(sizeGb: number, diskType: string): number {
  return sizeGb * (GCP_DISK_HOURLY_PER_GB[diskType] ?? GCP_DISK_HOURLY_PER_GB["pd-standard"]!);
}

/** Statuses that accrue cost. Stopped VMs and deleted disks don't. */
const BILLABLE = new Set(["RUNNING", "ACTIVE", "READY", "UNATTACHED", "ATTACHED"]);
export function isBillable(status: string | null | undefined): boolean {
  return BILLABLE.has((status ?? "").toUpperCase());
}
