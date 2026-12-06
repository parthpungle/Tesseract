/**
 * Compliance & governance snapshot. Ported from server/src/routes/compliance.ts.
 * Pure: callers load resources, recent successful actions and open anomalies.
 */

export const DEFAULT_APPROVED_REGIONS = [
  "us-east-1",
  "us-east-2",
  "us-west-1",
  "us-west-2",
  "eu-west-1",
  "us-central1",
  "us-east1",
  "us-west1",
  "europe-west1",
];
export const DEFAULT_REQUIRED_LABELS = ["env", "team"];

export interface ComplianceResource {
  externalId: string;
  name: string | null;
  resourceType: string;
  status: string | null;
  region: string | null;
  hourlyCost: number;
  tags: Record<string, string>;
  metadata: Record<string, unknown>;
}

export interface ComplianceAction {
  executedAt: Date;
  resourceExternalId: string;
  resourceType: string;
  actionType: string;
  status: string;
  savingsMonthlyProjected: number | null;
  dryRun: boolean;
}

export interface ComplianceAnomaly {
  anomalyType: string;
  resourceExternalId: string;
  resourceType: string;
}

export type RiskSeverity = "critical" | "high" | "medium" | "low";

export interface RiskItem {
  type:
    | "untagged_resource"
    | "orphan_disk"
    | "public_bucket"
    | "unapproved_region"
    | "idle_not_stopped";
  severity: RiskSeverity;
  resourceId: string;
  resourceName: string | null;
  resourceType: string;
  issue: string;
  monthlyCost: number;
}

export interface ComplianceOptions {
  approvedRegions?: string[];
  requiredLabels?: string[];
  monitoringPeriodDays?: number;
}

const money = (n: number) => Number(n.toFixed(2));
const monthly = (r: ComplianceResource) => money(r.hourlyCost * 730);
const SEVERITY_ORDER: Record<RiskSeverity, number> = { critical: 0, high: 1, medium: 2, low: 3 };

/** Labels live in the `tags` column now; legacy rows kept them in metadata.labels. */
export function resourceLabels(r: ComplianceResource): Record<string, string> {
  const legacy = r.metadata.labels;
  return {
    ...(legacy && typeof legacy === "object" ? (legacy as Record<string, string>) : {}),
    ...r.tags,
  };
}

export function buildComplianceReport(
  resources: ComplianceResource[],
  recentActions: ComplianceAction[],
  openAnomalies: ComplianceAnomaly[],
  opts: ComplianceOptions = {},
) {
  const approvedRegions = opts.approvedRegions ?? DEFAULT_APPROVED_REGIONS;
  const requiredLabels = opts.requiredLabels ?? DEFAULT_REQUIRED_LABELS;

  const missingLabels = (r: ComplianceResource) => {
    const labels = resourceLabels(r);
    return requiredLabels.filter((l) => !labels[l]);
  };

  const untagged = resources.filter((r) => missingLabels(r).length > 0);
  const unapprovedRegion = resources.filter(
    (r) => Boolean(r.region) && !approvedRegions.some((ar) => (r.region ?? "").startsWith(ar)),
  );
  const orphanDisks = resources.filter(
    (r) => r.resourceType === "disk" && r.status === "unattached",
  );
  const publicBuckets = resources.filter(
    (r) => r.resourceType === "gcs" && r.metadata.publicAccessPrevention === "inherited",
  );
  const idleUnresolved = openAnomalies.filter((a) => a.anomalyType === "idle_instance");

  const riskItems: RiskItem[] = [
    ...untagged.map((r) => ({
      type: "untagged_resource" as const,
      severity: "medium" as const,
      resourceId: r.externalId,
      resourceName: r.name,
      resourceType: r.resourceType,
      issue: `Missing required labels: ${missingLabels(r).join(", ")}`,
      monthlyCost: monthly(r),
    })),
    ...orphanDisks.map((r) => ({
      type: "orphan_disk" as const,
      severity: "high" as const,
      resourceId: r.externalId,
      resourceName: r.name,
      resourceType: "disk",
      issue: `Unattached disk — ${String(r.metadata.sizeGb ?? "?")}GB at $${monthly(r).toFixed(2)}/mo with no users`,
      monthlyCost: monthly(r),
    })),
    ...publicBuckets.map((r) => ({
      type: "public_bucket" as const,
      severity: "critical" as const,
      resourceId: r.externalId,
      resourceName: r.name,
      resourceType: "gcs",
      issue: "Storage bucket has public access not explicitly prevented",
      monthlyCost: monthly(r),
    })),
    ...unapprovedRegion.map((r) => ({
      type: "unapproved_region" as const,
      severity: "medium" as const,
      resourceId: r.externalId,
      resourceName: r.name,
      resourceType: r.resourceType,
      issue: `Resource deployed in ${r.region} — approved regions: ${approvedRegions.join(", ")}`,
      monthlyCost: monthly(r),
    })),
    ...idleUnresolved.map((a) => ({
      type: "idle_not_stopped" as const,
      severity: "high" as const,
      resourceId: a.resourceExternalId,
      resourceName: a.resourceExternalId.split("/").pop() ?? a.resourceExternalId,
      resourceType: a.resourceType,
      issue: "Idle VM detected but optimizer action is pending approval",
      monthlyCost: 0,
    })),
  ].sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);

  const byType = new Map<string, { count: number; savings: number }>();
  for (const a of recentActions) {
    const cur = byType.get(a.actionType) ?? { count: 0, savings: 0 };
    cur.count++;
    cur.savings += a.savingsMonthlyProjected ?? 0;
    byType.set(a.actionType, cur);
  }

  const flagged = new Set(riskItems.map((r) => r.resourceId));
  return {
    monitoringPeriodDays: opts.monitoringPeriodDays ?? 30,
    complianceScore: Math.max(0, 100 - riskItems.length * 5 - publicBuckets.length * 10),
    summary: {
      totalResources: resources.length,
      compliantResources: resources.filter((r) => !flagged.has(r.externalId)).length,
      riskItems: riskItems.length,
      totalRiskMonthlyCost: money(riskItems.reduce((s, r) => s + r.monthlyCost, 0)),
      totalSaved30d: money(recentActions.reduce((s, a) => s + (a.savingsMonthlyProjected ?? 0), 0)),
      actionsTaken30d: recentActions.length,
      openAnomalies: openAnomalies.length,
    },
    riskItems,
    actionsAudit: recentActions.slice(0, 50).map((a) => ({
      executedAt: a.executedAt,
      resourceId: a.resourceExternalId,
      resourceType: a.resourceType,
      actionType: a.actionType,
      status: a.status,
      savingsMonthly: a.savingsMonthlyProjected,
      dryRun: a.dryRun,
    })),
    actionsByType: [...byType.entries()]
      .map(([actionType, d]) => ({
        actionType,
        count: d.count,
        totalMonthlySavings: money(d.savings),
      }))
      .sort((a, b) => b.totalMonthlySavings - a.totalMonthlySavings),
  };
}

export type ComplianceReport = ReturnType<typeof buildComplianceReport>;
