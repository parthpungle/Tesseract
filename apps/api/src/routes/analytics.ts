import { resources } from "@cloudsnip/db";
import {
  type CostClassification,
  classifyFleet,
  evaluateFleet,
  generateRecommendations,
  simulateWhatIf,
  type WorkloadProfile,
} from "@cloudsnip/intelligence";
import { and, eq, inArray } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { notFound } from "../lib/http-errors";
import { legacyLabels, machineType, usageStats } from "../lib/resources";
import { daysAgo } from "../lib/sql";
import { errors, HOURS_PER_MONTH, IdParams, round } from "../schemas";

const Classification = z.enum(["CRITICAL_WASTE", "NECESSARY_EXPENSE", "EFFICIENT", "IGNORABLE"]);
const Workload = z.enum(["idle", "stable", "high_load", "spiky"]);
const BILLABLE = ["RUNNING", "active", "attached", "unattached"];

const str = (v: unknown) => (typeof v === "string" ? v : undefined);
const numOrUndef = (v: unknown) => (typeof v === "number" ? v : undefined);

const ClassificationResult = z
  .object({
    resourceId: z.uuid(),
    resourceName: z.string(),
    instanceType: z.string(),
    classification: Classification,
    costContribution: z.number().describe("% of fleet cost"),
    efficiencyScore: z.number(),
    monthlyCost: z.number(),
    avgCpu: z.number(),
    avgMemory: z.number(),
    reasoning: z.string(),
  })
  .meta({ id: "ClassificationResult" });

const Recommendation = z
  .object({
    id: z.string(),
    type: z.enum(["rightsize", "stop_idle", "delete_unused", "change_tier", "reserve"]),
    resourceId: z.uuid(),
    resourceName: z.string(),
    resourceType: z.string(),
    currentConfig: z.string(),
    recommendedConfig: z.string(),
    reason: z.string(),
    estimatedMonthlySavings: z.number(),
    confidence: z.enum(["high", "medium", "low"]),
    classification: Classification,
    workloadProfile: Workload,
  })
  .meta({ id: "Recommendation" });

const Decision = z
  .object({
    resourceId: z.uuid(),
    resourceName: z.string(),
    action: z.enum(["STOP", "DOWNSIZE", "KEEP", "IGNORE", "MONITOR"]),
    score: z.number(),
    confidence: z.number(),
    reasoning: z.string(),
    savingsIfActed: z.number(),
    overrideReason: z.string().optional(),
  })
  .meta({ id: "Decision" });

const asClassification = (v: string | null): CostClassification =>
  Classification.safeParse(v).data ?? "IGNORABLE";
const asWorkload = (v: string | null): WorkloadProfile => Workload.safeParse(v).data ?? "stable";
const growth = (p: unknown) => {
  const u = (p ?? {}) as { growthRate?: number; trend?: string };
  const trend = u.trend === "increasing" || u.trend === "decreasing" ? u.trend : "flat";
  return { growthRate: u.growthRate ?? 0, trend } as const;
};

export const analyticsRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    "/cost-breakdown",
    {
      schema: {
        tags: ["analytics"],
        operationId: "getCostBreakdown",
        response: {
          200: z.object({
            data: z.array(
              z.object({
                resourceId: z.uuid(),
                externalId: z.string(),
                name: z.string(),
                resourceType: z.string(),
                instanceType: z.string(),
                workloadProfile: z.string(),
                classification: z.string(),
                hourlyCost: z.number(),
                monthlyCost: z.number(),
                costContribution: z.number().describe("% of fleet cost"),
                efficiencyScore: z.number().nullable().describe("0..100"),
                status: z.string().nullable(),
                region: z.string().nullable(),
                tags: z.record(z.string(), z.string()),
              }),
            ),
            fleet: z.object({
              totalHourlyCost: z.number(),
              totalMonthlyCost: z.number(),
              resourceCount: z.number().int(),
            }),
          }),
          ...errors,
        },
      },
    },
    async (req) => {
      const rows = await req.inOrg((tx) =>
        tx
          .select()
          .from(resources)
          .where(and(eq(resources.orgId, req.orgId), inArray(resources.status, BILLABLE))),
      );
      const totalHourly = rows.reduce((s, r) => s + r.hourlyCost, 0);
      const totalMonthly = totalHourly * HOURS_PER_MONTH;
      const data = rows
        .map((r) => {
          const monthly = r.hourlyCost * HOURS_PER_MONTH;
          return {
            resourceId: r.id,
            externalId: r.externalId,
            name: r.name ?? r.externalId,
            resourceType: r.resourceType,
            instanceType: machineType(r) ?? "N/A",
            workloadProfile: r.workloadProfile ?? "unknown",
            classification: r.classification ?? "UNKNOWN",
            hourlyCost: round(r.hourlyCost, 6),
            monthlyCost: round(monthly),
            costContribution: totalMonthly > 0 ? round((monthly / totalMonthly) * 100) : 0,
            efficiencyScore: r.efficiencyScore == null ? null : round(r.efficiencyScore * 100, 1),
            status: r.status,
            region: r.region,
            tags: { ...legacyLabels(r), ...r.tags },
          };
        })
        .sort((a, b) => b.monthlyCost - a.monthlyCost);
      return {
        data,
        fleet: {
          totalHourlyCost: round(totalHourly, 6),
          totalMonthlyCost: round(totalMonthly),
          resourceCount: rows.length,
        },
      };
    },
  );

  app.get(
    "/classification",
    {
      schema: {
        tags: ["analytics"],
        operationId: "getClassification",
        response: {
          200: z.object({
            data: z.array(ClassificationResult),
            summary: z.object({
              total: z.number().int(),
              CRITICAL_WASTE: z.number().int(),
              NECESSARY_EXPENSE: z.number().int(),
              EFFICIENT: z.number().int(),
              IGNORABLE: z.number().int(),
              totalWastedMonthly: z.number(),
            }),
          }),
          ...errors,
        },
      },
    },
    async (req) =>
      req.inOrg(async (tx) => {
        const rows = await tx
          .select()
          .from(resources)
          .where(
            and(
              eq(resources.orgId, req.orgId),
              inArray(resources.resourceType, ["compute", "disk"]),
            ),
          );
        const stats = await usageStats(
          tx,
          req.orgId,
          daysAgo(7),
          rows.map((r) => r.id),
        );
        const data = classifyFleet(
          rows.map((r) => ({
            resourceId: r.id,
            resourceName: r.name ?? r.externalId,
            instanceType: r.instanceType ?? "unknown",
            hourlyCost: r.hourlyCost,
            avgCpu: stats.get(r.id)?.avgCpu ?? 0,
            avgMemory: stats.get(r.id)?.avgMem ?? 0,
            status: r.status ?? "UNKNOWN",
          })),
        );
        const countOf = (c: CostClassification) =>
          data.filter((d) => d.classification === c).length;
        return {
          data,
          summary: {
            total: data.length,
            CRITICAL_WASTE: countOf("CRITICAL_WASTE"),
            NECESSARY_EXPENSE: countOf("NECESSARY_EXPENSE"),
            EFFICIENT: countOf("EFFICIENT"),
            IGNORABLE: countOf("IGNORABLE"),
            totalWastedMonthly: round(
              data
                .filter((d) => d.classification === "CRITICAL_WASTE")
                .reduce((s, d) => s + d.monthlyCost, 0),
            ),
          },
        };
      }),
  );

  app.get(
    "/recommendations",
    {
      schema: {
        tags: ["analytics"],
        operationId: "listRecommendations",
        response: {
          200: z.object({
            data: z.array(Recommendation),
            totalPotentialSavings: z.number(),
            count: z.number().int(),
          }),
          ...errors,
        },
      },
    },
    async (req) =>
      req.inOrg(async (tx) => {
        const rows = await tx.select().from(resources).where(eq(resources.orgId, req.orgId));
        const stats = await usageStats(tx, req.orgId, daysAgo(7));
        const data = rows
          .flatMap((r) => {
            const s = stats.get(r.id);
            return generateRecommendations({
              resourceId: r.id,
              resourceName: r.name ?? r.externalId,
              resourceType: r.resourceType,
              instanceType: machineType(r) ?? "unknown",
              region: r.region ?? "us-east-1",
              hourlyCost: r.hourlyCost,
              avgCpu: s?.avgCpu ?? 0,
              maxCpu: s?.maxCpu ?? 0,
              avgMemory: s?.avgMem ?? 0,
              status: r.status ?? "UNKNOWN",
              classification: asClassification(r.classification),
              workloadProfile: asWorkload(r.workloadProfile),
              storageTier: str(r.metadata.storageClass)?.toLowerCase(),
              storageGB: numOrUndef(r.metadata.sizeGB),
              diskType: str(r.metadata.diskType),
              diskSizeGB: numOrUndef(r.metadata.sizeGb),
            });
          })
          .sort((a, b) => b.estimatedMonthlySavings - a.estimatedMonthlySavings);
        return {
          data,
          totalPotentialSavings: round(data.reduce((s, r) => s + r.estimatedMonthlySavings, 0)),
          count: data.length,
        };
      }),
  );

  app.get(
    "/decisions",
    {
      schema: {
        tags: ["analytics"],
        operationId: "listDecisions",
        description:
          "Decision-engine verdict per resource. Honours do-not-terminate tags, production and growth.",
        response: {
          200: z.object({
            data: z.array(Decision),
            summary: z.object({
              STOP: z.number().int(),
              DOWNSIZE: z.number().int(),
              KEEP: z.number().int(),
              IGNORE: z.number().int(),
              MONITOR: z.number().int(),
              totalPotentialSavings: z.number(),
            }),
          }),
          ...errors,
        },
      },
    },
    async (req) => {
      const rows = await req.inOrg((tx) =>
        tx
          .select()
          .from(resources)
          .where(
            and(
              eq(resources.orgId, req.orgId),
              inArray(resources.resourceType, ["compute", "disk"]),
            ),
          ),
      );
      const data = evaluateFleet(
        rows.map((r) => ({
          resourceId: r.id,
          resourceName: r.name ?? r.externalId,
          classification: asClassification(r.classification),
          costContribution: r.costContribution ?? 0,
          efficiencyScore: r.efficiencyScore ?? 0,
          monthlyCost: r.hourlyCost * HOURS_PER_MONTH,
          ...growth(r.predictedUsage),
          workloadProfile: r.workloadProfile ?? "stable",
          tags: { ...legacyLabels(r), ...r.tags },
        })),
      );
      const n = (a: string) => data.filter((d) => d.action === a).length;
      return {
        data,
        summary: {
          STOP: n("STOP"),
          DOWNSIZE: n("DOWNSIZE"),
          KEEP: n("KEEP"),
          IGNORE: n("IGNORE"),
          MONITOR: n("MONITOR"),
          totalPotentialSavings: round(data.reduce((s, d) => s + d.savingsIfActed, 0)),
        },
      };
    },
  );

  app.post(
    "/simulate-scenario",
    {
      config: { permission: ["read", "Cost"] },
      schema: {
        tags: ["analytics"],
        operationId: "simulateScenario",
        body: IdParams.extend({ scenario: z.enum(["stop", "downsize", "change_tier"]) }),
        response: {
          200: z
            .object({
              scenarioLabel: z.string(),
              currentMonthlyCost: z.number(),
              projectedMonthlyCost: z.number(),
              monthlySavings: z.number(),
              annualSavings: z.number(),
              riskLevel: z.enum(["low", "medium", "high"]),
              explanation: z.string(),
            })
            .meta({ id: "ScenarioResult" }),
          ...errors,
        },
      },
    },
    async (req) => {
      const [r] = await req.inOrg((tx) =>
        tx
          .select()
          .from(resources)
          .where(and(eq(resources.orgId, req.orgId), eq(resources.id, req.body.id))),
      );
      if (!r) throw notFound("Resource");
      return simulateWhatIf(
        r.name ?? r.externalId,
        machineType(r) ?? "t3.medium",
        r.hourlyCost,
        r.region ?? "us-east-1",
        req.body.scenario,
        asWorkload(r.workloadProfile),
      );
    },
  );
};
