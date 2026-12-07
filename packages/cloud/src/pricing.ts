/**
 * List-price estimates used when billing export data isn't available.
 * GCP prices ported from server/src/collectors/{cloud-billing,resource-inventory}.ts.
 * AWS and Azure tables cover common sizes; unknown sizes fall back to the
 * cheapest listed one, as the GCP table always has.
 */
import type { CloudProvider, ResourceType } from "@tesseract/shared";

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

// ─── AWS (us-east-1, Linux on-demand list prices) ─────────────────────────────

export const AWS_HOURLY_PRICING: Record<string, number> = {
  "t2.micro": 0.0116,
  "t2.small": 0.023,
  "t2.medium": 0.0464,
  "t3.nano": 0.0052,
  "t3.micro": 0.0104,
  "t3.small": 0.0208,
  "t3.medium": 0.0416,
  "t3.large": 0.0832,
  "t3.xlarge": 0.1664,
  "t4g.micro": 0.0084,
  "t4g.small": 0.0168,
  "t4g.medium": 0.0336,
  "m5.large": 0.096,
  "m5.xlarge": 0.192,
  "m5.2xlarge": 0.384,
  "m6i.large": 0.096,
  "m6i.xlarge": 0.192,
  "m7i.large": 0.1008,
  "c5.large": 0.085,
  "c5.xlarge": 0.17,
  "c6i.large": 0.085,
  "r5.large": 0.126,
  "r6i.large": 0.126,
};

/** EBS, per GB-month. */
export const AWS_EBS_MONTHLY_PER_GB: Record<string, number> = {
  gp2: 0.1,
  gp3: 0.08,
  io1: 0.125,
  io2: 0.125,
  st1: 0.045,
  sc1: 0.015,
  standard: 0.05,
};

export function awsInstanceHourlyCost(instanceType: string): number {
  return AWS_HOURLY_PRICING[instanceType] ?? AWS_HOURLY_PRICING["t3.nano"]!;
}

export function awsVolumeHourlyCost(sizeGb: number, volumeType: string): number {
  return (sizeGb * (AWS_EBS_MONTHLY_PER_GB[volumeType] ?? AWS_EBS_MONTHLY_PER_GB.gp2!)) / 730;
}

// ─── Azure (East US, Linux pay-as-you-go list prices) ─────────────────────────

/** Keys are lower-case; Azure reports sizes as e.g. "Standard_B2s". */
export const AZURE_HOURLY_PRICING: Record<string, number> = {
  standard_b1s: 0.0104,
  standard_b1ms: 0.0207,
  standard_b2s: 0.0416,
  standard_b2ms: 0.0832,
  standard_b4ms: 0.166,
  standard_a1_v2: 0.043,
  standard_d2s_v3: 0.096,
  standard_d4s_v3: 0.192,
  standard_d2s_v5: 0.096,
  standard_d4s_v5: 0.192,
  standard_d2as_v5: 0.086,
  standard_e2s_v5: 0.126,
  standard_f2s_v2: 0.0846,
};

/** Managed disks, approximate per GB-month (Azure bills by size tier). */
export const AZURE_DISK_MONTHLY_PER_GB: Record<string, number> = {
  standard_lrs: 0.045,
  standardssd_lrs: 0.075,
  standardssd_zrs: 0.094,
  premium_lrs: 0.15,
  premium_zrs: 0.19,
  premiumv2_lrs: 0.12,
  ultrassd_lrs: 0.15,
};

export function azureVmHourlyCost(vmSize: string): number {
  return AZURE_HOURLY_PRICING[vmSize.toLowerCase()] ?? AZURE_HOURLY_PRICING.standard_b1s!;
}

export function azureDiskHourlyCost(sizeGb: number, sku: string): number {
  const perGb =
    AZURE_DISK_MONTHLY_PER_GB[sku.toLowerCase()] ?? AZURE_DISK_MONTHLY_PER_GB.standard_lrs!;
  return (sizeGb * perGb) / 730;
}

// ─── Service names ────────────────────────────────────────────────────────────

/** Service name per provider, as stored in `cost_samples.service`. */
export const PROVIDER_SERVICE_NAMES: Record<CloudProvider, Record<ResourceType, string>> = {
  gcp: SERVICE_NAMES,
  aws: {
    compute: "Amazon EC2",
    cloud_function: "AWS Lambda",
    gcs: "Amazon S3",
    disk: "Amazon EBS",
    cloud_sql: "Amazon RDS",
  },
  azure: {
    compute: "Azure Virtual Machines",
    cloud_function: "Azure Functions",
    gcs: "Azure Storage",
    disk: "Azure Managed Disks",
    cloud_sql: "Azure SQL Database",
  },
};

export function serviceName(provider: CloudProvider, resourceType: ResourceType): string {
  return PROVIDER_SERVICE_NAMES[provider][resourceType];
}

/**
 * Statuses that accrue cost. Stopped VMs and deleted disks don't. POWERED_OFF
 * is an Azure VM shut down from inside the OS: still allocated, still billed.
 */
const BILLABLE = new Set(["RUNNING", "ACTIVE", "READY", "UNATTACHED", "ATTACHED", "POWERED_OFF"]);
export function isBillable(status: string | null | undefined): boolean {
  return BILLABLE.has((status ?? "").toUpperCase());
}
