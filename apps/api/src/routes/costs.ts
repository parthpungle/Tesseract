import { costSamples, resources } from "@tesseract/db";
import {
  generateForecast,
  type ForecastPoint as HourlyForecast,
  summarizeForecast,
} from "@tesseract/intelligence";
import { and, desc, eq, gt, isNotNull, isNull, max, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { legacyLabels } from "../lib/resources";
import { bucketUnit, daysAgo, hoursAgo, num, toDate, truncUtc } from "../lib/sql";
import { errors, HOURS_PER_MONTH, IsoDate, round } from "../schemas";

const ForecastPoint = z.object({
  ds: IsoDate,
  yhat: z.number(),
  yhatLower: z.number(),
  yhatUpper: z.number(),
});

const Forecast = z
  .object({
    forecast: z.array(ForecastPoint),
    projectedEomCost: z.number().nullable(),
    next24hCost: z.number().nullable(),
    next7dCost: z.number().nullable(),
    trend: z.enum(["increasing", "decreasing", "flat"]).nullable(),
    growthRate: z.number().nullable(),
    confidenceInterval: z.tuple([z.number(), z.number()]).nullable(),
    method: z.string().nullable(),
    message: z.string().optional(),
  })
  .meta({ id: "CostForecast" });

export const costsRoutes: FastifyPluginAsyncZod = async (app) => {
  /**
   * Fleet cost rate per bucket. Per-resource samples are averaged within the
   * bucket first, so a resource sampled 12×/hour still counts once.
   */
  app.get(
    "/trend",
    {
      schema: {
        tags: ["costs"],
        operationId: "getCostTrend",
        description: "Hourly cost rate ($/hr) per resource type, bucketed by hour or day.",
        querystring: z.object({ hours: z.coerce.number().int().min(1).max(168).default(24) }),
        response: {
          200: z.object({
            bucket: z.enum(["hour", "day"]),
            data: z.array(
              z.object({
                bucket: IsoDate,
                resourceType: z.string(),
                hourlyCost: z.number(),
                resourceCount: z.number().int(),
              }),
            ),
          }),
          ...errors,
        },
      },
    },
    async (req) => {
      const unit = bucketUnit(req.query.hours);
      const bucket = truncUtc(unit, costSamples.time);
      const rows = await req.inOrg(async (tx) => {
        const perResource = tx
          .select({
            bucket: bucket.as("bucket"),
            resourceType: sql<string>`${resources.resourceType}::text`.as("resource_type"),
            cost: sql<number>`avg(${costSamples.cost})`.as("cost"),
          })
          .from(costSamples)
          .innerJoin(resources, eq(resources.id, costSamples.resourceId))
          .where(
            and(
              eq(costSamples.orgId, req.orgId),
              isNotNull(costSamples.resourceId),
              gt(costSamples.time, hoursAgo(req.query.hours)),
            ),
          )
          .groupBy(bucket, resources.resourceType, costSamples.resourceId)
          .as("per_resource");
        return tx
          .select({
            bucket: sql<Date>`${perResource.bucket}`.mapWith(toDate),
            resourceType: perResource.resourceType,
            hourlyCost: num(sql`sum(${perResource.cost})`),
            resourceCount: num(sql`count(*)`),
          })
          .from(perResource)
          .groupBy(perResource.bucket, perResource.resourceType)
          .orderBy(perResource.bucket);
      });
      return { bucket: unit, data: rows };
    },
  );

  app.get(
    "/by-service",
    {
      schema: {
        tags: ["costs"],
        operationId: "getCostByService",
        description: "Total cost per service over the last 7 days (service-level samples).",
        response: {
          200: z.object({
            data: z.array(z.object({ service: z.string(), total: z.number(), latest: IsoDate })),
          }),
          ...errors,
        },
      },
    },
    async (req) => {
      const total = num(sql`sum(${costSamples.cost})`);
      const rows = await req.inOrg((tx) =>
        tx
          .select({ service: costSamples.service, total, latest: max(costSamples.time) })
          .from(costSamples)
          .where(
            and(
              eq(costSamples.orgId, req.orgId),
              isNull(costSamples.resourceId),
              gt(costSamples.time, daysAgo(7)),
            ),
          )
          .groupBy(costSamples.service)
          .orderBy(desc(total)),
      );
      return { data: rows.map((r) => ({ ...r, latest: r.latest! })) };
    },
  );

  app.get(
    "/daily",
    {
      schema: {
        tags: ["costs"],
        operationId: "getDailyCost",
        description: "Daily cost per service over the last 30 days.",
        response: {
          200: z.object({
            data: z.array(z.object({ day: IsoDate, service: z.string(), cost: z.number() })),
          }),
          ...errors,
        },
      },
    },
    async (req) => {
      const day = truncUtc("day", costSamples.time);
      const rows = await req.inOrg((tx) =>
        tx
          .select({ day, service: costSamples.service, cost: num(sql`sum(${costSamples.cost})`) })
          .from(costSamples)
          .where(
            and(
              eq(costSamples.orgId, req.orgId),
              isNull(costSamples.resourceId),
              gt(costSamples.time, daysAgo(30)),
            ),
          )
          .groupBy(day, costSamples.service)
          .orderBy(day),
      );
      return { data: rows };
    },
  );

  app.get(
    "/by-label",
    {
      schema: {
        tags: ["costs"],
        operationId: "getCostByLabel",
        description:
          "Monthly run-rate grouped by `key:value` label; unlabelled resources grouped together.",
        response: {
          200: z.object({
            data: z.array(
              z.object({ label: z.string(), monthlyCost: z.number(), count: z.number().int() }),
            ),
          }),
          ...errors,
        },
      },
    },
    async (req) => {
      const rows = await req.inOrg((tx) =>
        tx
          .select({
            tags: resources.tags,
            metadata: resources.metadata,
            hourlyCost: resources.hourlyCost,
          })
          .from(resources)
          .where(eq(resources.orgId, req.orgId)),
      );
      const acc = new Map<string, { cost: number; count: number }>();
      const add = (key: string, cost: number) => {
        const cur = acc.get(key) ?? { cost: 0, count: 0 };
        cur.cost += cost;
        cur.count++;
        acc.set(key, cur);
      };
      for (const r of rows) {
        const monthly = r.hourlyCost * HOURS_PER_MONTH;
        const labels = Object.entries({ ...legacyLabels(r), ...r.tags });
        if (labels.length === 0) add("unlabeled", monthly);
        for (const [k, v] of labels) add(`${k}:${v}`, monthly);
      }
      return {
        data: [...acc.entries()]
          .map(([label, v]) => ({ label, monthlyCost: round(v.cost), count: v.count }))
          .sort((a, b) => b.monthlyCost - a.monthlyCost),
      };
    },
  );

  app.get(
    "/forecast",
    {
      schema: {
        tags: ["costs"],
        operationId: "getCostForecast",
        description:
          "7-day forecast of the fleet hourly cost rate from the last 7 days: statsforecast AutoETS with a daily season from the ML service, or Holt double exponential smoothing when the ML service is unavailable. `method` says which.",
        response: { 200: Forecast, ...errors },
      },
    },
    async (req) => {
      const hour = truncUtc("hour", costSamples.time);
      const series = await req.inOrg(async (tx) => {
        const perResource = tx
          .select({ hour: hour.as("hour"), cost: sql<number>`avg(${costSamples.cost})`.as("cost") })
          .from(costSamples)
          .where(
            and(
              eq(costSamples.orgId, req.orgId),
              isNotNull(costSamples.resourceId),
              gt(costSamples.time, daysAgo(7)),
            ),
          )
          .groupBy(hour, costSamples.resourceId)
          .as("per_resource");
        return tx
          .select({
            ds: sql<Date>`${perResource.hour}`.mapWith(toDate),
            y: num(sql`sum(${perResource.cost})`),
          })
          .from(perResource)
          .groupBy(perResource.hour)
          .orderBy(perResource.hour);
      });

      if (series.length < 6) {
        return {
          forecast: [],
          projectedEomCost: null,
          next24hCost: null,
          next7dCost: null,
          trend: null,
          growthRate: null,
          confidenceInterval: null,
          method: null,
          message: "Not enough data for forecasting (need at least 6 hourly points)",
        };
      }
      const f = (await mlForecast(app, series)) ?? generateForecast(series, 168);
      return {
        ...f,
        forecast: f.forecast.map((p) => ({
          ds: p.ds,
          yhat: p.yhat,
          yhatLower: p.yhat_lower,
          yhatUpper: p.yhat_upper,
        })),
      };
    },
  );
};

/** The ML service's forecast, or null (not configured, down, or refused) to use Holt. */
async function mlForecast(app: FastifyInstance, series: Array<{ ds: Date; y: number }>) {
  if (!app.ml) return null;
  try {
    const res = await app.ml.forecast({
      series: series.map((p) => ({ ds: p.ds.toISOString(), y: Math.max(0, p.y) })),
      horizon: 168,
      level: 80,
    });
    const points: HourlyForecast[] = res.forecast.map((p) => ({
      ds: p.ds,
      yhat: p.yhat,
      yhat_lower: p.yhat_lower,
      yhat_upper: p.yhat_upper,
    }));
    return summarizeForecast(series, points, res.method);
  } catch (err) {
    app.log.debug(
      { err: err instanceof Error ? err.message : String(err) },
      "ML forecast unavailable",
    );
    return null;
  }
}
