import { metrics, resources, type Tx } from "@tesseract/db";
import { ResourceType } from "@tesseract/shared";
import { and, eq, gt, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { IsoDate } from "../schemas";
import { num } from "./sql";

export type ResourceRow = typeof resources.$inferSelect;

export const ResourceDto = z
  .object({
    id: z.uuid(),
    externalId: z.string(),
    resourceType: ResourceType,
    name: z.string().nullable(),
    status: z.string().nullable(),
    region: z.string().nullable(),
    tags: z.record(z.string(), z.string()),
    hourlyCost: z.number(),
    monthlyCost: z.number(),
    instanceType: z.string().nullable(),
    workloadProfile: z.string().nullable(),
    classification: z.string().nullable(),
    costContribution: z.number().nullable(),
    efficiencyScore: z.number().nullable(),
    metadata: z.record(z.string(), z.unknown()),
    firstSeen: IsoDate,
    lastSeen: IsoDate,
  })
  .meta({ id: "Resource" });

export const ResourceRef = z
  .object({
    id: z.uuid(),
    externalId: z.string(),
    name: z.string().nullable(),
    resourceType: ResourceType,
  })
  .meta({ id: "ResourceRef" });

export function toResourceDto(r: ResourceRow): z.output<typeof ResourceDto> {
  return {
    id: r.id,
    externalId: r.externalId,
    resourceType: r.resourceType,
    name: r.name,
    status: r.status,
    region: r.region,
    tags: { ...legacyLabels(r), ...r.tags },
    hourlyCost: r.hourlyCost,
    monthlyCost: Number((r.hourlyCost * 730).toFixed(2)),
    instanceType: r.instanceType ?? machineType(r),
    workloadProfile: r.workloadProfile,
    classification: r.classification,
    costContribution: r.costContribution,
    efficiencyScore: r.efficiencyScore,
    metadata: r.metadata,
    firstSeen: r.firstSeen,
    lastSeen: r.lastSeen,
  };
}

export const resourceRefColumns = {
  id: resources.id,
  externalId: resources.externalId,
  name: resources.name,
  resourceType: resources.resourceType,
};

/** Legacy collectors stored GCP labels under metadata.labels. */
export function legacyLabels(r: Pick<ResourceRow, "metadata">): Record<string, string> {
  const l = r.metadata.labels;
  return l && typeof l === "object" ? (l as Record<string, string>) : {};
}

export function machineType(r: Pick<ResourceRow, "instanceType" | "metadata">): string | null {
  if (r.instanceType) return r.instanceType;
  const m = r.metadata.machineType;
  return typeof m === "string" ? m : null;
}

export interface UsageStats {
  avgCpu: number;
  maxCpu: number;
  avgMem: number;
  cpuSamples: number;
}

/** Average/max CPU and average memory per resource since `since`. */
export async function usageStats(
  tx: Tx,
  orgId: string,
  since: Date,
  resourceIds?: string[],
): Promise<Map<string, UsageStats>> {
  if (resourceIds && resourceIds.length === 0) return new Map();
  const rows = await tx
    .select({
      resourceId: metrics.resourceId,
      metricName: metrics.metricName,
      avg: num(sql`avg(${metrics.value})`),
      max: num(sql`max(${metrics.value})`),
      n: num(sql`count(*)`),
    })
    .from(metrics)
    .where(
      and(
        eq(metrics.orgId, orgId),
        gt(metrics.time, since),
        inArray(metrics.metricName, ["cpuutilization", "memoryutilization"]),
        resourceIds ? inArray(metrics.resourceId, resourceIds) : undefined,
      ),
    )
    .groupBy(metrics.resourceId, metrics.metricName);

  const out = new Map<string, UsageStats>();
  for (const r of rows) {
    const s = out.get(r.resourceId) ?? { avgCpu: 0, maxCpu: 0, avgMem: 0, cpuSamples: 0 };
    if (r.metricName === "cpuutilization") {
      s.avgCpu = r.avg;
      s.maxCpu = r.max;
      s.cpuSamples = r.n;
    } else {
      s.avgMem = r.avg;
    }
    out.set(r.resourceId, s);
  }
  return out;
}
