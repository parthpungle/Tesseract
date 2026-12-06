/**
 * Success measures from PROBLEM_STATEMENT.md: how fast anomalies are found
 * and fixed, how much is fixed without a human, how often detection is wrong,
 * and what it saved.
 */
import { actionEvents, actions, anomalies } from "@cloudsnip/db";
import { and, count, eq, exists, gt, inArray, isNotNull, type SQL, sql } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { num } from "../lib/sql";
import { errors, round } from "../schemas";

const Stat = z.object({
  avg: z.number().nullable(),
  p95: z.number().nullable(),
  samples: z.number().int(),
});

const Kpis = z
  .object({
    windowDays: z.number().int(),
    anomaliesDetected: z.number().int(),
    detectionLatencySeconds: Stat.describe("detected_at − first anomalous sample"),
    timeToFixSeconds: Stat.describe("execution − detection, for executed actions"),
    approvalWaitSeconds: Stat.describe("decision − request, for human decisions"),
    actionsExecuted: z.number().int(),
    autoExecuted: z.number().int(),
    autoFixRate: z.number().nullable().describe("0..1: executed without a human approval"),
    feedbackCount: z.number().int(),
    falsePositiveRate: z
      .number()
      .nullable()
      .describe("0..1: 'not an issue' among anomalies with feedback"),
    approvalsPending: z.number().int(),
    approvalsExpired: z.number().int(),
    blockedByGuardrails: z.number().int(),
    savingsMonthly: z.number(),
  })
  .meta({ id: "Kpis" });

const seconds = (expr: SQL) => sql`extract(epoch from ${expr})`;
const stat = (expr: SQL) => ({
  avg: sql<number | null>`avg(${expr})`.mapWith(Number),
  p95: sql<number | null>`percentile_cont(0.95) within group (order by ${expr})`.mapWith(Number),
  samples: count(),
});
const roundStat = (s: { avg: number | null; p95: number | null; samples: number } | undefined) => ({
  avg: s?.avg == null ? null : round(s.avg, 1),
  p95: s?.p95 == null ? null : round(s.p95, 1),
  samples: s?.samples ?? 0,
});
const ratio = (a: number, b: number) => (b > 0 ? round(a / b, 4) : null);

export const kpiRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    "",
    {
      schema: {
        tags: ["analytics"],
        operationId: "getKpis",
        querystring: z.object({ days: z.coerce.number().int().min(1).max(365).default(30) }),
        response: { 200: Kpis, ...errors },
      },
    },
    async (req) => {
      const since = new Date(Date.now() - req.query.days * 86_400_000);
      const org = req.orgId;
      const executed = and(
        eq(actions.orgId, org),
        inArray(actions.status, ["success", "rolled_back"]),
        gt(actions.executedAt, since),
      );
      const byHuman = (statuses: ("approved" | "rejected")[]) =>
        exists(
          sql`(select 1 from ${actionEvents} where ${actionEvents.actionId} = ${actions.id} and ${actionEvents.actorType} <> 'system' and ${inArray(actionEvents.toStatus, statuses)})`,
        );

      return req.inOrg(async (tx) => {
        const latencyExpr = seconds(sql`${anomalies.detectedAt} - ${anomalies.observedAt}`);
        const [latency] = await tx
          .select(stat(latencyExpr))
          .from(anomalies)
          .where(
            and(
              eq(anomalies.orgId, org),
              gt(anomalies.detectedAt, since),
              isNotNull(anomalies.observedAt),
            ),
          );

        const fixExpr = seconds(sql`${actions.executedAt} - ${anomalies.detectedAt}`);
        const [fix] = await tx
          .select(stat(fixExpr))
          .from(actions)
          .innerJoin(anomalies, eq(anomalies.id, actions.anomalyId))
          .where(executed);

        const waitExpr = seconds(sql`${actions.decidedAt} - ${actions.requestedAt}`);
        const [wait] = await tx
          .select(stat(waitExpr))
          .from(actions)
          .where(
            and(
              eq(actions.orgId, org),
              gt(actions.decidedAt, since),
              byHuman(["approved", "rejected"]),
            ),
          );

        const [acts] = await tx
          .select({
            executed: count(),
            auto: num(sql`count(*) filter (where not ${byHuman(["approved"])})`),
            savings: num(
              sql`sum(${actions.savingsMonthlyProjected}) filter (where ${actions.status} = 'success')`,
            ),
          })
          .from(actions)
          .where(executed);

        const [states] = await tx
          .select({
            pending: num(sql`count(*) filter (where ${actions.status} = 'pending_approval')`),
            expired: num(
              sql`count(*) filter (where ${actions.status} = 'expired' and ${actions.decidedAt} > ${since})`,
            ),
            blocked: num(
              sql`count(*) filter (where ${actions.status} = 'rejected' and ${actions.requestedAt} > ${since} and not ${byHuman(["rejected"])})`,
            ),
          })
          .from(actions)
          .where(eq(actions.orgId, org));

        const [anoms] = await tx
          .select({
            detected: count(),
            feedback: num(sql`count(*) filter (where ${anomalies.feedback} is not null)`),
            notAnIssue: num(sql`count(*) filter (where ${anomalies.feedback} = 'not_an_issue')`),
          })
          .from(anomalies)
          .where(and(eq(anomalies.orgId, org), gt(anomalies.detectedAt, since)));

        return {
          windowDays: req.query.days,
          anomaliesDetected: anoms?.detected ?? 0,
          detectionLatencySeconds: roundStat(latency),
          timeToFixSeconds: roundStat(fix),
          approvalWaitSeconds: roundStat(wait),
          actionsExecuted: acts?.executed ?? 0,
          autoExecuted: acts?.auto ?? 0,
          autoFixRate: ratio(acts?.auto ?? 0, acts?.executed ?? 0),
          feedbackCount: anoms?.feedback ?? 0,
          falsePositiveRate: ratio(anoms?.notAnIssue ?? 0, anoms?.feedback ?? 0),
          approvalsPending: states?.pending ?? 0,
          approvalsExpired: states?.expired ?? 0,
          blockedByGuardrails: states?.blocked ?? 0,
          savingsMonthly: round(acts?.savings ?? 0, 2),
        };
      });
    },
  );
};
