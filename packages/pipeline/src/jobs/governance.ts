/**
 * Budgets, cost intelligence and retention. Ported from
 * server/src/budget-checker.ts and server/src/intelligence/runner.ts.
 */
import { isBillable } from "@cloudsnip/cloud";
import { budgets, costSamples, metrics, organizations, resources } from "@cloudsnip/db";
import {
  classifyFleet,
  classifyWorkload,
  type DecisionInput,
  detectGrowthRate,
  evaluateFleet,
  type ResourceInput,
  trendDirection,
} from "@cloudsnip/intelligence";
import { and, asc, eq, gt, inArray, isNotNull, lt, ne, sql } from "drizzle-orm";
import { type Ctx, mergedTags, tracked } from "../context";

const HOURS_PER_MONTH = 730;

// ─── budgets ──────────────────────────────────────────────────────────────────

export async function checkBudgets(ctx: Ctx, orgId: string) {
  return tracked(ctx, orgId, "budgets", null, async () => {
    const now = ctx.now();
    const { rows, fleet } = await ctx.inOrg(orgId, async (tx) => ({
      rows: await tx.select().from(budgets).where(eq(budgets.orgId, orgId)),
      fleet: await tx
        .select({
          resourceType: resources.resourceType,
          status: resources.status,
          hourlyCost: resources.hourlyCost,
        })
        .from(resources)
        .where(eq(resources.orgId, orgId)),
    }));
    const active = fleet.filter((r) => isBillable(r.status));
    let alerts = 0;

    for (const b of rows) {
      const spend = active
        .filter((r) => b.resourceType === null || r.resourceType === b.resourceType)
        .reduce((s, r) => s + r.hourlyCost * HOURS_PER_MONTH, 0);
      const percentUsed = b.monthlyLimit > 0 ? (spend / b.monthlyLimit) * 100 : 0;
      // A new month starts with a clean slate of alerts.
      const sameMonth =
        b.lastChecked !== null &&
        b.lastChecked.getUTCFullYear() === now.getUTCFullYear() &&
        b.lastChecked.getUTCMonth() === now.getUTCMonth();
      const sent = sameMonth ? b.alertsSent : [];
      const crossed = b.alertThresholds.filter((t) => percentUsed >= t && !sent.includes(t));

      await ctx.inOrg(orgId, (tx) =>
        tx
          .update(budgets)
          .set({
            currentSpend: Number(spend.toFixed(2)),
            lastChecked: now,
            alertsSent: [...sent, ...crossed],
          })
          .where(and(eq(budgets.orgId, orgId), eq(budgets.id, b.id))),
      );
      for (const threshold of crossed) {
        alerts++;
        ctx.publisher.publish(orgId, {
          type: "budget.alert",
          data: {
            budgetId: b.id,
            name: b.name,
            threshold,
            percentUsed: Number(percentUsed.toFixed(1)),
            currentSpend: Number(spend.toFixed(2)),
            monthlyLimit: b.monthlyLimit,
          },
        });
      }
    }
    return { budgets: rows.length, alerts };
  });
}

// ─── intelligence ─────────────────────────────────────────────────────────────

export async function runIntelligence(ctx: Ctx, orgId: string) {
  return tracked(ctx, orgId, "intelligence", null, async () => {
    const since = new Date(ctx.now().getTime() - 7 * 24 * 3_600_000);
    const { fleet, stats, costs } = await ctx.inOrg(orgId, async (tx) => ({
      fleet: await tx
        .select()
        .from(resources)
        .where(and(eq(resources.orgId, orgId), ne(resources.status, "DELETED"))),
      stats: await tx
        .select({
          resourceId: metrics.resourceId,
          name: metrics.metricName,
          avg: sql<number>`avg(${metrics.value})`.mapWith(Number),
          stdDev: sql<number>`coalesce(stddev_pop(${metrics.value}), 0)`.mapWith(Number),
          count: sql<number>`count(*)`.mapWith(Number),
        })
        .from(metrics)
        .where(
          and(
            eq(metrics.orgId, orgId),
            gt(metrics.time, since),
            inArray(metrics.metricName, ["cpuutilization", "memoryutilization"]),
          ),
        )
        .groupBy(metrics.resourceId, metrics.metricName),
      // Hourly per-resource cost series for growth detection.
      costs: await tx
        .select({
          resourceId: costSamples.resourceId,
          hour: sql<string>`date_trunc('hour', ${costSamples.time})`.mapWith((v) => new Date(v)),
          cost: sql<number>`avg(${costSamples.cost})`.mapWith(Number),
        })
        .from(costSamples)
        .where(
          and(
            eq(costSamples.orgId, orgId),
            gt(costSamples.time, since),
            isNotNull(costSamples.resourceId),
          ),
        )
        .groupBy(costSamples.resourceId, sql`date_trunc('hour', ${costSamples.time})`)
        .orderBy(asc(sql`date_trunc('hour', ${costSamples.time})`)),
    }));
    if (fleet.length === 0) return { resources: 0 };

    const cpu = new Map<string, { avg: number; stdDev: number; count: number }>();
    const mem = new Map<string, number>();
    for (const s of stats) {
      if (s.name === "cpuutilization") cpu.set(s.resourceId, s);
      else mem.set(s.resourceId, s.avg);
    }
    const series = new Map<string, { ds: Date; y: number }[]>();
    for (const c of costs) {
      const list = series.get(c.resourceId!) ?? [];
      list.push({ ds: c.hour, y: c.cost });
      series.set(c.resourceId!, list);
    }

    const growth = new Map<string, number>();
    for (const r of fleet) {
      const pts = series.get(r.id);
      if (r.resourceType === "compute" && pts && pts.length > 10)
        growth.set(r.id, detectGrowthRate(pts));
    }

    const inputs: ResourceInput[] = fleet
      .filter((r) => r.resourceType === "compute" || r.resourceType === "disk")
      .map((r) => ({
        resourceId: r.id,
        resourceName: r.name ?? r.externalId,
        instanceType: r.instanceType ?? String(r.metadata.machineType ?? "unknown"),
        hourlyCost: r.hourlyCost,
        avgCpu: cpu.get(r.id)?.avg ?? 0,
        avgMemory: mem.get(r.id) ?? 0,
        status: r.status ?? "UNKNOWN",
      }));
    const classified = classifyFleet(inputs);
    const byId = new Map(classified.map((c) => [c.resourceId, c]));

    await ctx.inOrg(orgId, async (tx) => {
      for (const r of fleet) {
        const s = cpu.get(r.id);
        const c = byId.get(r.id);
        const g = growth.get(r.id);
        const set = {
          ...(s && s.count > 5 ? { workloadProfile: classifyWorkload(s.avg, s.stdDev) } : {}),
          ...(c
            ? {
                classification: c.classification,
                costContribution: c.costContribution,
                efficiencyScore: c.efficiencyScore,
              }
            : {}),
          ...(g !== undefined
            ? {
                predictedUsage: {
                  ...r.predictedUsage,
                  growthRate: Number(g.toFixed(2)),
                  trend: trendDirection(g),
                },
              }
            : {}),
        };
        if (Object.keys(set).length > 0) {
          await tx
            .update(resources)
            .set(set)
            .where(and(eq(resources.orgId, orgId), eq(resources.id, r.id)));
        }
      }
    });

    const decisions = evaluateFleet(
      classified.map((c): DecisionInput => {
        const r = fleet.find((x) => x.id === c.resourceId)!;
        const g = growth.get(r.id) ?? r.predictedUsage?.growthRate ?? 0;
        return {
          resourceId: c.resourceId,
          resourceName: c.resourceName,
          classification: c.classification,
          costContribution: c.costContribution,
          efficiencyScore: c.efficiencyScore,
          monthlyCost: c.monthlyCost,
          growthRate: g,
          trend: trendDirection(g),
          workloadProfile: r.workloadProfile ?? "stable",
          tags: mergedTags(r),
        };
      }),
    );
    const actionable = decisions.filter((d) => d.action === "STOP" || d.action === "DOWNSIZE");
    const result = {
      classified: classified.length,
      wasteful: classified.filter((c) => c.classification === "CRITICAL_WASTE").length,
      actionable: actionable.length,
      potentialSavings: Number(actionable.reduce((s, d) => s + d.savingsIfActed, 0).toFixed(2)),
    };
    ctx.publisher.publish(orgId, { type: "intelligence.updated", data: result });
    return { resources: fleet.length, ...result };
  });
}

// ─── retention ────────────────────────────────────────────────────────────────

/** Without TimescaleDB's retention policy, old metrics are deleted here. */
export async function prune(ctx: Ctx) {
  const cutoff = new Date(ctx.now().getTime() - ctx.config.metricsRetentionDays * 86_400_000);
  const orgs = await ctx.db.select({ id: organizations.id }).from(organizations);
  for (const { id: orgId } of orgs) {
    await ctx.inOrg(orgId, (tx) =>
      tx.delete(metrics).where(and(eq(metrics.orgId, orgId), lt(metrics.time, cutoff))),
    );
  }
  return { orgs: orgs.length };
}
