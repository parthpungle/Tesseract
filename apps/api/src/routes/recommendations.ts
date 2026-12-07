import { resources } from "@tesseract/db";
import { basicRecommendations } from "@tesseract/intelligence";
import { and, eq } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { machineType, usageStats } from "../lib/resources";
import { daysAgo } from "../lib/sql";
import { errors, round } from "../schemas";

const BasicRecommendation = z
  .object({
    id: z.string(),
    type: z.enum(["rightsize", "stop_idle", "delete_unused"]),
    resourceId: z.string().describe("Provider resource id"),
    resourceName: z.string().nullable(),
    resourceType: z.enum(["compute", "disk"]),
    currentConfig: z.string(),
    recommendedConfig: z.string(),
    reason: z.string(),
    estimatedMonthlySavings: z.number(),
    confidence: z.enum(["high", "medium", "low"]),
  })
  .meta({ id: "BasicRecommendation" });

const str = (v: unknown) => (typeof v === "string" ? v : undefined);
const numOrUndef = (v: unknown) => (typeof v === "number" ? v : undefined);

export const recommendationsRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    "",
    {
      schema: {
        tags: ["recommendations"],
        operationId: "listBasicRecommendations",
        description:
          "Rule-based right-sizing, idle-stop and disk clean-up suggestions (7-day CPU).",
        response: {
          200: z.object({
            data: z.array(BasicRecommendation),
            totalPotentialSavings: z.number(),
            count: z.number().int(),
          }),
          ...errors,
        },
      },
    },
    async (req) =>
      req.inOrg(async (tx) => {
        const vms = await tx
          .select()
          .from(resources)
          .where(
            and(
              eq(resources.orgId, req.orgId),
              eq(resources.resourceType, "compute"),
              eq(resources.status, "RUNNING"),
            ),
          );
        const disks = await tx
          .select()
          .from(resources)
          .where(
            and(
              eq(resources.orgId, req.orgId),
              eq(resources.resourceType, "disk"),
              eq(resources.status, "unattached"),
            ),
          );
        const stats = await usageStats(
          tx,
          req.orgId,
          daysAgo(7),
          vms.map((v) => v.id),
        );

        const data = basicRecommendations(
          vms.map((v) => {
            const s = stats.get(v.id);
            return {
              externalId: v.externalId,
              name: v.name,
              hourlyCost: v.hourlyCost,
              machineType: machineType(v) ?? "unknown",
              avgCpu: s?.avgCpu ?? 0,
              maxCpu: s?.maxCpu ?? 0,
              sampleCount: s?.cpuSamples ?? 0,
            };
          }),
          disks.map((d) => ({
            externalId: d.externalId,
            name: d.name,
            hourlyCost: d.hourlyCost,
            sizeGb: numOrUndef(d.metadata.sizeGb),
            diskType: str(d.metadata.diskType),
          })),
        );
        return {
          data,
          totalPotentialSavings: round(data.reduce((s, r) => s + r.estimatedMonthlySavings, 0)),
          count: data.length,
        };
      }),
  );
};
