import { actions, anomalies, cloudAccounts, pipelineRuns, resources } from "@cloudsnip/db";
import { and, count, desc, eq, gt, inArray, isNotNull, ne, sql } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import type { Config } from "../config";
import { requireJobs } from "../lib/http-errors";
import { bucketUnit, hoursAgo, num, truncUtc } from "../lib/sql";
import { ErrorResponse, errors, IsoDate } from "../schemas";

const ACTIVE = ["RUNNING", "active"];
const BILLABLE = ["RUNNING", "active", "unattached"];

const Summary = z
  .object({
    totalResources: z.number().int(),
    activeResources: z.number().int(),
    openAnomalies: z.number().int(),
    anomalies24h: z.number().int(),
    pendingApprovals: z.number().int(),
    actionsTaken: z.number().int(),
    totalMonthlySavings: z.number(),
    totalHourlySavings: z.number(),
    currentHourlyCost: z.number(),
    connectedCloudAccounts: z.number().int(),
  })
  .meta({ id: "DashboardSummary" });

const PipelineStatus = z
  .object({
    lastRunAt: IsoDate.nullable(),
    nextRunIn: z.number().int().nullable(),
    cyclesCompleted: z.number().int().nullable(),
    lastRunDurationMs: z.number().int().nullable(),
    isRunning: z.boolean().nullable(),
    mlOnline: z.boolean(),
    lastRunStatus: z.enum(["success", "failed"]).nullable(),
    lastError: z.string().nullable(),
    workerMode: z.enum(["embedded", "external", "off"]),
  })
  .meta({ id: "PipelineStatus" });

export const dashboardRoutes: FastifyPluginAsyncZod<{ config: Config }> = async (app, opts) => {
  app.get(
    "/summary",
    {
      schema: {
        tags: ["dashboard"],
        operationId: "getDashboardSummary",
        response: { 200: Summary, ...errors },
      },
    },
    async (req) => {
      const org = req.orgId;
      return req.inOrg(async (tx) => {
        const [resRow] = await tx
          .select({
            total: count(),
            active: num(sql`count(*) filter (where ${inArray(resources.status, ACTIVE)})`),
            hourlyCost: num(
              sql`sum(${resources.hourlyCost}) filter (where ${inArray(resources.status, BILLABLE)})`,
            ),
          })
          .from(resources)
          .where(eq(resources.orgId, org));
        const [anomRow] = await tx
          .select({
            open: num(sql`count(*) filter (where not ${anomalies.resolved})`),
            last24h: num(sql`count(*) filter (where ${gt(anomalies.detectedAt, hoursAgo(24))})`),
          })
          .from(anomalies)
          .where(eq(anomalies.orgId, org));
        const [actRow] = await tx
          .select({
            succeeded: num(sql`count(*) filter (where ${actions.status} = 'success')`),
            pending: num(sql`count(*) filter (where ${actions.status} = 'pending_approval')`),
            monthly: num(
              sql`sum(${actions.savingsMonthlyProjected}) filter (where ${actions.status} = 'success')`,
            ),
            hourly: num(
              sql`sum(${actions.savingsHourly}) filter (where ${actions.status} = 'success')`,
            ),
          })
          .from(actions)
          .where(eq(actions.orgId, org));
        const [acctRow] = await tx
          .select({ n: count() })
          .from(cloudAccounts)
          .where(and(eq(cloudAccounts.orgId, org), eq(cloudAccounts.enabled, true)));

        return {
          totalResources: resRow?.total ?? 0,
          activeResources: resRow?.active ?? 0,
          currentHourlyCost: resRow?.hourlyCost ?? 0,
          openAnomalies: anomRow?.open ?? 0,
          anomalies24h: anomRow?.last24h ?? 0,
          pendingApprovals: actRow?.pending ?? 0,
          actionsTaken: actRow?.succeeded ?? 0,
          totalMonthlySavings: actRow?.monthly ?? 0,
          totalHourlySavings: actRow?.hourly ?? 0,
          connectedCloudAccounts: acctRow?.n ?? 0,
        };
      });
    },
  );

  app.get(
    "/anomaly-timeline",
    {
      schema: {
        tags: ["dashboard"],
        operationId: "getAnomalyTimeline",
        querystring: z.object({ hours: z.coerce.number().int().min(1).max(720).default(168) }),
        response: {
          200: z.object({
            bucket: z.enum(["hour", "day"]),
            data: z.array(
              z.object({ bucket: IsoDate, detected: z.number().int(), resolved: z.number().int() }),
            ),
          }),
          ...errors,
        },
      },
    },
    async (req) => {
      const { hours } = req.query;
      const unit = bucketUnit(hours);
      const cutoff = hoursAgo(hours);
      return req.inOrg(async (tx) => {
        const detectedBucket = truncUtc(unit, anomalies.detectedAt);
        const resolvedBucket = truncUtc(unit, anomalies.resolvedAt);
        const detected = await tx
          .select({ bucket: detectedBucket, n: count() })
          .from(anomalies)
          .where(and(eq(anomalies.orgId, req.orgId), gt(anomalies.detectedAt, cutoff)))
          .groupBy(detectedBucket);
        const resolved = await tx
          .select({ bucket: resolvedBucket, n: count() })
          .from(anomalies)
          .where(
            and(
              eq(anomalies.orgId, req.orgId),
              eq(anomalies.resolved, true),
              isNotNull(anomalies.resolvedAt),
              gt(anomalies.resolvedAt, cutoff),
            ),
          )
          .groupBy(resolvedBucket);

        const merged = new Map<number, { bucket: Date; detected: number; resolved: number }>();
        for (const r of detected) {
          merged.set(r.bucket.getTime(), { bucket: r.bucket, detected: r.n, resolved: 0 });
        }
        for (const r of resolved) {
          const cur = merged.get(r.bucket.getTime()) ?? {
            bucket: r.bucket,
            detected: 0,
            resolved: 0,
          };
          cur.resolved = r.n;
          merged.set(r.bucket.getTime(), cur);
        }
        return {
          bucket: unit,
          data: [...merged.values()].sort((a, b) => a.bucket.getTime() - b.bucket.getTime()),
        };
      });
    },
  );

  app.get(
    "/pipeline-status",
    {
      schema: {
        tags: ["dashboard"],
        operationId: "getPipelineStatus",
        description:
          "Collection runs recorded by the worker for this organization. Fields are null before the first run.",
        response: { 200: PipelineStatus, ...errors },
      },
    },
    async (req) => {
      const mlCheck = async () => {
        try {
          const r = await fetch(`${opts.config.ML_SERVICE_URL}/health`, {
            signal: AbortSignal.timeout(2000),
          });
          return r.ok;
        } catch {
          return false;
        }
      };
      const collects = and(eq(pipelineRuns.orgId, req.orgId), eq(pipelineRuns.kind, "collect"));
      const [mlOnline, { last, running, cycles }] = await Promise.all([
        mlCheck(),
        req.inOrg(async (tx) => {
          const [last] = await tx
            .select()
            .from(pipelineRuns)
            .where(and(collects, ne(pipelineRuns.status, "running")))
            .orderBy(desc(pipelineRuns.startedAt))
            .limit(1);
          // A run that never finished (crashed worker) stops counting after 15 minutes.
          const [running] = await tx
            .select({ n: count() })
            .from(pipelineRuns)
            .where(
              and(
                eq(pipelineRuns.orgId, req.orgId),
                eq(pipelineRuns.status, "running"),
                gt(pipelineRuns.startedAt, new Date(Date.now() - 15 * 60_000)),
              ),
            );
          const [cycles] = await tx
            .select({ n: count() })
            .from(pipelineRuns)
            .where(and(collects, eq(pipelineRuns.status, "success")));
          return { last, running: running?.n ?? 0, cycles: cycles?.n ?? 0 };
        }),
      ]);
      const intervalMs = opts.config.COLLECT_INTERVAL_SECONDS * 1000;
      return {
        lastRunAt: last?.finishedAt ?? null,
        nextRunIn: last
          ? Math.max(0, Math.round((last.startedAt.getTime() + intervalMs - Date.now()) / 1000))
          : null,
        cyclesCompleted: cycles,
        lastRunDurationMs: last?.durationMs ?? null,
        isRunning: running > 0,
        mlOnline,
        lastRunStatus: last ? (last.status as "success" | "failed") : null,
        lastError: last?.error ?? null,
        workerMode: opts.config.WORKER_MODE,
      };
    },
  );

  app.post(
    "/trigger-scan",
    {
      config: { permission: ["trigger", "Scan"] },
      schema: {
        tags: ["dashboard"],
        operationId: "triggerScan",
        description:
          "Queues collection for every enabled cloud account, followed by detection and remediation planning.",
        response: { 202: z.object({ message: z.string() }), 503: ErrorResponse, ...errors },
      },
    },
    async (req, reply) => {
      await requireJobs(app.jobs).scan(req.orgId);
      return reply.code(202).send({ message: "Scan queued" });
    },
  );
};
