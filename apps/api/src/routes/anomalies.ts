import { actions, anomalies, resources } from "@cloudsnip/db";
import { ActionStatus, ActionType, AnomalyType, Severity } from "@cloudsnip/shared";
import { and, avg, count, desc, eq, gt, inArray, sql } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { notFound } from "../lib/http-errors";
import { ResourceRef, resourceRefColumns } from "../lib/resources";
import { daysAgo, hoursAgo, num } from "../lib/sql";
import { errors, IdParams, IsoDate, ListQuery, QueryBool } from "../schemas";

const Explanation = z.object({
  headline: z.string(),
  whatHappened: z.string(),
  whyItMatters: z.string(),
  whatWeDid: z.string(),
  impact: z.string(),
  confidenceStatement: z.string(),
});

const Feedback = z.enum(["confirmed", "not_an_issue"]);

export const AnomalyDto = z
  .object({
    id: z.uuid(),
    detectedAt: IsoDate,
    resource: ResourceRef,
    anomalyType: AnomalyType,
    severity: Severity,
    score: z.number(),
    metricSnapshot: z.record(z.string(), z.number()),
    description: z.string().nullable(),
    explanation: Explanation.nullable(),
    resolved: z.boolean(),
    resolvedAt: IsoDate.nullable(),
    resolvedBy: z.string().nullable(),
    feedback: Feedback.nullable(),
    action: z
      .object({
        id: z.uuid(),
        actionType: ActionType,
        status: ActionStatus,
        savingsMonthlyProjected: z.number().nullable(),
      })
      .nullable(),
  })
  .meta({ id: "Anomaly" });

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

export const anomaliesRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    "",
    {
      schema: {
        tags: ["anomalies"],
        operationId: "listAnomalies",
        querystring: ListQuery.extend({
          resolved: QueryBool.optional(),
          severity: Severity.optional(),
        }),
        response: { 200: z.object({ data: z.array(AnomalyDto) }), ...errors },
      },
    },
    async (req) => {
      const { limit, offset, resolved, severity } = req.query;
      return req.inOrg(async (tx) => {
        const rows = await tx
          .select({ anomaly: anomalies, resource: resourceRefColumns })
          .from(anomalies)
          .innerJoin(resources, eq(resources.id, anomalies.resourceId))
          .where(
            and(
              eq(anomalies.orgId, req.orgId),
              resolved === undefined ? undefined : eq(anomalies.resolved, resolved),
              severity ? eq(anomalies.severity, severity) : undefined,
            ),
          )
          .orderBy(desc(anomalies.detectedAt))
          .limit(limit)
          .offset(offset);

        const ids = rows.map((r) => r.anomaly.id);
        const linked = ids.length
          ? await tx
              .select({
                id: actions.id,
                anomalyId: actions.anomalyId,
                actionType: actions.actionType,
                status: actions.status,
                savingsMonthlyProjected: actions.savingsMonthlyProjected,
              })
              .from(actions)
              .where(and(eq(actions.orgId, req.orgId), inArray(actions.anomalyId, ids)))
              .orderBy(desc(actions.requestedAt))
          : [];
        const latestAction = new Map<string, (typeof linked)[number]>();
        for (const a of linked) {
          if (a.anomalyId && !latestAction.has(a.anomalyId)) latestAction.set(a.anomalyId, a);
        }

        return {
          data: rows.map(({ anomaly: a, resource }) => {
            const act = latestAction.get(a.id);
            return {
              id: a.id,
              detectedAt: a.detectedAt,
              resource,
              anomalyType: a.anomalyType,
              severity: a.severity,
              score: a.score,
              metricSnapshot: a.metricSnapshot,
              description: a.description,
              explanation: a.explanation,
              resolved: a.resolved,
              resolvedAt: a.resolvedAt,
              resolvedBy: a.resolvedBy,
              feedback: a.feedback,
              action: act
                ? {
                    id: act.id,
                    actionType: act.actionType,
                    status: act.status,
                    savingsMonthlyProjected: act.savingsMonthlyProjected,
                  }
                : null,
            };
          }),
        };
      });
    },
  );

  app.get(
    "/stats",
    {
      schema: {
        tags: ["anomalies"],
        operationId: "getAnomalyStats",
        description: "Counts by type and severity over the last 24 hours.",
        response: {
          200: z.object({
            data: z.array(
              z.object({
                anomalyType: AnomalyType,
                severity: Severity,
                count: z.number().int(),
                avgScore: z.number(),
              }),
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
            anomalyType: anomalies.anomalyType,
            severity: anomalies.severity,
            count: count(),
            avgScore: num(sql`${avg(anomalies.score)}`),
          })
          .from(anomalies)
          .where(and(eq(anomalies.orgId, req.orgId), gt(anomalies.detectedAt, hoursAgo(24))))
          .groupBy(anomalies.anomalyType, anomalies.severity)
          .orderBy(desc(count())),
      );
      return { data: rows };
    },
  );

  app.get(
    "/heatmap",
    {
      schema: {
        tags: ["anomalies"],
        operationId: "getAnomalyHeatmap",
        description: "Anomalies per weekday × hour (UTC) over the last 7 days.",
        response: {
          200: z.object({
            periodDays: z.literal(7),
            maxCount: z.number().int(),
            cells: z.array(
              z.object({
                day: z.enum(DAYS),
                dayIndex: z.number().int().min(0).max(6),
                hour: z.number().int().min(0).max(23),
                count: z.number().int(),
                types: z.array(AnomalyType),
              }),
            ),
          }),
          ...errors,
        },
      },
    },
    async (req) => {
      const dow = sql<number>`extract(dow from ${anomalies.detectedAt} at time zone 'UTC')::int`;
      const hour = sql<number>`extract(hour from ${anomalies.detectedAt} at time zone 'UTC')::int`;
      const rows = await req.inOrg((tx) =>
        tx
          .select({
            dow: dow.mapWith(Number),
            hour: hour.mapWith(Number),
            count: count(),
            types: sql<string[]>`array_agg(distinct ${anomalies.anomalyType}::text)`,
          })
          .from(anomalies)
          .where(and(eq(anomalies.orgId, req.orgId), gt(anomalies.detectedAt, daysAgo(7))))
          .groupBy(dow, hour),
      );
      const byKey = new Map(rows.map((r) => [`${r.dow}-${r.hour}`, r]));
      const cells = [];
      for (let d = 0; d < 7; d++) {
        for (let h = 0; h < 24; h++) {
          const r = byKey.get(`${d}-${h}`);
          cells.push({
            day: DAYS[d]!,
            dayIndex: d,
            hour: h,
            count: r?.count ?? 0,
            types: (r?.types ?? []).filter((t): t is AnomalyType =>
              (AnomalyType.options as readonly string[]).includes(t),
            ),
          });
        }
      }
      return {
        periodDays: 7 as const,
        maxCount: Math.max(1, ...cells.map((c) => c.count)),
        cells,
      };
    },
  );

  app.patch(
    "/:id/feedback",
    {
      config: { permission: ["update", "Anomaly"] },
      schema: {
        tags: ["anomalies"],
        operationId: "setAnomalyFeedback",
        description: "Mark an anomaly as a real problem or a false positive.",
        params: IdParams,
        body: z.object({ feedback: Feedback.nullable() }),
        response: { 200: z.object({ id: z.uuid(), feedback: Feedback.nullable() }), ...errors },
      },
    },
    async (req) => {
      const [row] = await req.inOrg((tx) =>
        tx
          .update(anomalies)
          .set({ feedback: req.body.feedback })
          .where(and(eq(anomalies.orgId, req.orgId), eq(anomalies.id, req.params.id)))
          .returning({ id: anomalies.id, feedback: anomalies.feedback }),
      );
      if (!row) throw notFound("Anomaly");
      return row;
    },
  );
};
