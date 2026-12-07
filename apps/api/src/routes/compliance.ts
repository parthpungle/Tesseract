import { actions, anomalies, resources } from "@tesseract/db";
import { buildComplianceReport } from "@tesseract/intelligence";
import { and, desc, eq, gt } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { daysAgo } from "../lib/sql";
import { errors, IsoDate } from "../schemas";

const Severity = z.enum(["critical", "high", "medium", "low"]);

const ComplianceReport = z
  .object({
    generatedAt: IsoDate,
    monitoringPeriodDays: z.number().int(),
    complianceScore: z.number(),
    summary: z.object({
      totalResources: z.number().int(),
      compliantResources: z.number().int(),
      riskItems: z.number().int(),
      totalRiskMonthlyCost: z.number(),
      totalSaved30d: z.number(),
      actionsTaken30d: z.number().int(),
      openAnomalies: z.number().int(),
    }),
    riskItems: z.array(
      z.object({
        type: z.enum([
          "untagged_resource",
          "orphan_disk",
          "public_bucket",
          "unapproved_region",
          "idle_not_stopped",
        ]),
        severity: Severity,
        resourceId: z.string().describe("Provider resource id"),
        resourceName: z.string().nullable(),
        resourceType: z.string(),
        issue: z.string(),
        monthlyCost: z.number(),
      }),
    ),
    actionsAudit: z.array(
      z.object({
        executedAt: IsoDate,
        resourceId: z.string(),
        resourceType: z.string(),
        actionType: z.string(),
        status: z.string(),
        savingsMonthly: z.number().nullable(),
        dryRun: z.boolean(),
      }),
    ),
    actionsByType: z.array(
      z.object({
        actionType: z.string(),
        count: z.number().int(),
        totalMonthlySavings: z.number(),
      }),
    ),
  })
  .meta({ id: "ComplianceReport" });

export const complianceRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    "",
    {
      schema: {
        tags: ["compliance"],
        operationId: "getComplianceReport",
        response: { 200: ComplianceReport, ...errors },
      },
    },
    async (req) =>
      req.inOrg(async (tx) => {
        const org = req.orgId;
        const allResources = await tx.select().from(resources).where(eq(resources.orgId, org));
        const recent = await tx
          .select({
            action: actions,
            externalId: resources.externalId,
            resourceType: resources.resourceType,
          })
          .from(actions)
          .innerJoin(resources, eq(resources.id, actions.resourceId))
          .where(
            and(
              eq(actions.orgId, org),
              eq(actions.status, "success"),
              gt(actions.executedAt, daysAgo(30)),
            ),
          )
          .orderBy(desc(actions.executedAt));
        const open = await tx
          .select({
            anomalyType: anomalies.anomalyType,
            externalId: resources.externalId,
            resourceType: resources.resourceType,
          })
          .from(anomalies)
          .innerJoin(resources, eq(resources.id, anomalies.resourceId))
          .where(and(eq(anomalies.orgId, org), eq(anomalies.resolved, false)));

        const report = buildComplianceReport(
          allResources.map((r) => ({ ...r, externalId: r.externalId })),
          recent.map((r) => ({
            executedAt: r.action.executedAt ?? r.action.requestedAt,
            resourceExternalId: r.externalId,
            resourceType: r.resourceType,
            actionType: r.action.actionType,
            status: r.action.status,
            savingsMonthlyProjected: r.action.savingsMonthlyProjected,
            dryRun: r.action.dryRun,
          })),
          open.map((a) => ({
            anomalyType: a.anomalyType,
            resourceExternalId: a.externalId,
            resourceType: a.resourceType,
          })),
        );
        return { generatedAt: new Date(), ...report };
      }),
  );
};
