import { costSamples, resources } from "@tesseract/db";
import { estimateWhatIf, WHAT_IF_CHANGE_TYPES, whatIfOptions } from "@tesseract/intelligence";
import { and, avg, eq, gt } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { notFound } from "../lib/http-errors";
import { ResourceRef } from "../lib/resources";
import { daysAgo } from "../lib/sql";
import { errors } from "../schemas";

const WhatIfBody = z
  .object({
    resourceId: z.uuid().optional(),
    changeType: z.enum(WHAT_IF_CHANGE_TYPES),
    currentValue: z.union([z.string(), z.number()]).optional(),
    newValue: z.union([z.string(), z.number()]),
    unitCount: z.number().int().min(1).max(10_000).default(1),
  })
  .meta({ id: "WhatIfRequest" });

const WhatIfResponse = z
  .object({
    label: z.string(),
    changeType: z.enum(WHAT_IF_CHANGE_TYPES),
    currentCostHourly: z.number(),
    projectedCostHourly: z.number(),
    currentCostMonthly: z.number(),
    projectedCostMonthly: z.number(),
    savingsHourly: z.number(),
    savingsMonthly: z.number(),
    savingsYearly: z.number(),
    percentChange: z.number(),
    historicalAvgHourly: z.number(),
    resource: ResourceRef.nullable(),
  })
  .meta({ id: "WhatIfResult" });

export const whatIfRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    "",
    {
      config: { permission: ["read", "Cost"] },
      schema: {
        tags: ["costs"],
        operationId: "estimateWhatIf",
        description: "Projected cost of a configuration change. Touches no cloud resources.",
        body: WhatIfBody,
        response: { 200: WhatIfResponse, ...errors },
      },
    },
    async (req) => {
      const { resourceId, ...change } = req.body;
      return req.inOrg(async (tx) => {
        let resource: typeof resources.$inferSelect | undefined;
        let historical: number | undefined;
        if (resourceId) {
          [resource] = await tx
            .select()
            .from(resources)
            .where(and(eq(resources.orgId, req.orgId), eq(resources.id, resourceId)));
          if (!resource) throw notFound("Resource");
          const [hist] = await tx
            .select({ avg: avg(costSamples.cost) })
            .from(costSamples)
            .where(
              and(
                eq(costSamples.orgId, req.orgId),
                eq(costSamples.resourceId, resourceId),
                gt(costSamples.time, daysAgo(7)),
              ),
            );
          historical = hist?.avg == null ? undefined : Number(hist.avg);
        }
        const estimate = estimateWhatIf(change, resource ?? null, historical);
        return {
          ...estimate,
          resource: resource
            ? {
                id: resource.id,
                externalId: resource.externalId,
                name: resource.name,
                resourceType: resource.resourceType,
              }
            : null,
        };
      });
    },
  );

  app.get(
    "/options",
    {
      schema: {
        tags: ["costs"],
        operationId: "getWhatIfOptions",
        response: {
          200: z.object({
            machineTypes: z.array(
              z.object({ type: z.string(), hourlyCost: z.number(), monthlyCost: z.number() }),
            ),
            diskTypes: z.array(z.object({ type: z.string(), costPerGbMonth: z.number() })),
          }),
          ...errors,
        },
      },
    },
    async () => whatIfOptions(),
  );
};
