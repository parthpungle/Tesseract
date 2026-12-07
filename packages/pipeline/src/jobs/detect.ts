/**
 * Detection for one organization. Ported from server/src/anomaly/client.ts.
 *
 * Runs the rule layer on every resource, asks the ML service when one is
 * configured (and keeps going without it), merges both, and upserts one open
 * anomaly per (resource, type).
 */
import { anomalies, costSamples, metrics, resources } from "@tesseract/db";
import {
  type Detection,
  describeDetection,
  detectRuleAnomalies,
  generateExplanation,
  type MetricPoint,
  mergeDetections,
  type ResourceSeries,
  severityFor,
} from "@tesseract/intelligence";
import { AnomalyType } from "@tesseract/shared";
import { and, eq, gt, isNotNull, ne, sql } from "drizzle-orm";
import { z } from "zod";
import { type Ctx, tracked } from "../context";

// Inlined, not bound: SELECT and GROUP BY must contain the identical expression.
const STEP = sql.raw("300");
const METRIC_FIELDS: Record<string, keyof MetricPoint> = {
  cpuutilization: "cpu",
  invocations: "invocations",
  networkin: "networkIn",
  networkout: "networkOut",
};

const MlResponse = z.object({
  anomalies: z.array(
    z.object({
      resource_id: z.string(),
      anomaly_score: z.number(),
      anomaly_type: z.string(),
      contributing_factors: z.array(z.string()).default([]),
      latest_metrics: z.record(z.string(), z.number()).default({}),
    }),
  ),
});

export async function detect(ctx: Ctx, orgId: string) {
  return tracked(ctx, orgId, "detect", null, async () => {
    const now = ctx.now();
    const since = new Date(now.getTime() - ctx.config.detectWindowMs);
    const epochBucket = sql<number>`floor(extract(epoch from ${metrics.time}) / ${STEP}) * ${STEP}`;
    const costBucket = sql<number>`floor(extract(epoch from ${costSamples.time}) / ${STEP}) * ${STEP}`;

    const [fleet, metricRows, costRows] = await ctx.inOrg(orgId, (tx) =>
      Promise.all([
        tx
          .select({
            id: resources.id,
            externalId: resources.externalId,
            name: resources.name,
            resourceType: resources.resourceType,
            status: resources.status,
            hourlyCost: resources.hourlyCost,
          })
          .from(resources)
          .where(and(eq(resources.orgId, orgId), ne(resources.status, "DELETED"))),
        tx
          .select({
            resourceId: metrics.resourceId,
            t: epochBucket.mapWith(Number),
            name: metrics.metricName,
            value: sql<number>`avg(${metrics.value})`.mapWith(Number),
          })
          .from(metrics)
          .where(and(eq(metrics.orgId, orgId), gt(metrics.time, since)))
          .groupBy(metrics.resourceId, epochBucket, metrics.metricName),
        tx
          .select({
            resourceId: costSamples.resourceId,
            t: costBucket.mapWith(Number),
            value: sql<number>`avg(${costSamples.cost})`.mapWith(Number),
          })
          .from(costSamples)
          .where(
            and(
              eq(costSamples.orgId, orgId),
              gt(costSamples.time, since),
              isNotNull(costSamples.resourceId),
            ),
          )
          .groupBy(costSamples.resourceId, costBucket),
      ]),
    );

    // Pivot into one aligned point per (resource, 5-minute bucket).
    const points = new Map<string, Map<number, MetricPoint>>();
    const at = (resourceId: string, t: number) => {
      let byT = points.get(resourceId);
      if (!byT) {
        byT = new Map();
        points.set(resourceId, byT);
      }
      let p = byT.get(t);
      if (!p) {
        p = { time: new Date(t * 1000) };
        byT.set(t, p);
      }
      return p;
    };
    for (const m of metricRows) {
      const field = METRIC_FIELDS[m.name];
      if (field) (at(m.resourceId, m.t) as unknown as Record<string, number>)[field] = m.value;
    }
    for (const c of costRows) at(c.resourceId!, c.t).cost = c.value;

    const series: ResourceSeries[] = fleet.map((r) => ({
      resourceId: r.id,
      resourceType: r.resourceType,
      status: r.status,
      hourlyCost: r.hourlyCost,
      points: [...(points.get(r.id)?.values() ?? [])].sort(
        (a, b) => a.time.getTime() - b.time.getTime(),
      ),
    }));

    const rules = series.flatMap((s) => detectRuleAnomalies(s, now, ctx.config.thresholds));
    const ml = await detectWithMl(ctx, series, new Set(fleet.map((r) => r.id)));
    const detections = mergeDetections(ml.detections, rules);

    const byId = new Map(fleet.map((r) => [r.id, r]));
    let created = 0;
    let updated = 0;
    for (const d of detections) {
      const r = byId.get(d.resourceId)!;
      const severity = severityFor(d.anomalyType, d.score);
      const label = r.name ?? r.externalId;
      const e = generateExplanation({
        anomalyType: d.anomalyType,
        resourceId: label,
        resourceType: r.resourceType,
        severity,
        anomalyScore: d.score,
        metrics: d.latestMetrics,
      });
      const fields = {
        severity,
        score: d.score,
        metricSnapshot: d.latestMetrics,
        description: describeDetection(d, label),
        detectionSource: d.source,
        explanation: {
          headline: e.headline,
          whatHappened: e.what_happened,
          whyItMatters: e.why_it_matters,
          whatWeDid: e.what_we_did,
          impact: e.impact,
          confidenceStatement: e.confidence_statement,
        },
      };
      const inserted = await ctx.inOrg(orgId, async (tx) => {
        const [open] = await tx
          .select({ id: anomalies.id })
          .from(anomalies)
          .where(
            and(
              eq(anomalies.orgId, orgId),
              eq(anomalies.resourceId, d.resourceId),
              eq(anomalies.anomalyType, d.anomalyType),
              eq(anomalies.resolved, false),
            ),
          )
          .limit(1);
        if (open) {
          await tx.update(anomalies).set(fields).where(eq(anomalies.id, open.id));
          return null;
        }
        const [row] = await tx
          .insert(anomalies)
          .values({
            orgId,
            resourceId: d.resourceId,
            anomalyType: d.anomalyType,
            observedAt: d.observedAt,
            detectedAt: now,
            ...fields,
          })
          .returning({ id: anomalies.id });
        return row!.id;
      });
      if (inserted) {
        created++;
        ctx.publisher.publish(orgId, {
          type: "anomaly.detected",
          data: {
            anomalyId: inserted,
            resourceId: d.resourceId,
            anomalyType: d.anomalyType,
            severity,
            score: d.score,
          },
        });
      } else {
        updated++;
      }
    }

    if (detections.length > 0) {
      // Planning is idempotent per anomaly, so one waiting plan job per org is enough.
      await ctx.queue.add("plan", { orgId }, { jobId: `plan:${orgId}` });
    }
    return {
      resources: fleet.length,
      ruleDetections: rules.length,
      mlDetections: ml.detections.length,
      mlOnline: ml.online ? 1 : 0,
      created,
      updated,
    };
  });
}

/** Ask the ML service. Any failure means "no ML opinion", never a failed run. */
async function detectWithMl(
  ctx: Ctx,
  series: ResourceSeries[],
  known: Set<string>,
): Promise<{ online: boolean; detections: Detection[] }> {
  if (!ctx.config.mlServiceUrl) return { online: false, detections: [] };
  const rows = series.flatMap((s) =>
    s.points.map((p) => ({
      resource_id: s.resourceId,
      resource_type: s.resourceType,
      timestamp: p.time.toISOString(),
      cpu_utilization: p.cpu ?? 0,
      invocation_count: p.invocations ?? 0,
      network_in: p.networkIn ?? 0,
      network_out: p.networkOut ?? 0,
      estimated_hourly_cost: p.cost ?? s.hourlyCost,
    })),
  );
  if (rows.length < 8) return { online: false, detections: [] };
  try {
    const res = await ctx.fetch(`${ctx.config.mlServiceUrl}/detect`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ metrics: rows }),
      signal: AbortSignal.timeout(ctx.config.mlTimeoutMs),
    });
    if (!res.ok) throw new Error(`ML service returned ${res.status}`);
    const body = MlResponse.parse(await res.json());
    const latest = new Map(series.map((s) => [s.resourceId, s.points.at(-1)?.time]));
    const detections: Detection[] = [];
    for (const a of body.anomalies) {
      const type = AnomalyType.safeParse(a.anomaly_type);
      if (!type.success || !known.has(a.resource_id)) continue;
      if (a.anomaly_score < ctx.config.thresholds.anomalyScoreThreshold) continue;
      detections.push({
        resourceId: a.resource_id,
        anomalyType: type.data,
        score: Math.min(1, a.anomaly_score),
        contributingFactors: a.contributing_factors,
        latestMetrics: a.latest_metrics,
        observedAt: latest.get(a.resource_id) ?? ctx.now(),
        source: "ml",
      });
    }
    return { online: true, detections };
  } catch (err) {
    ctx.logger.warn(
      { err: err instanceof Error ? err.message : String(err) },
      "ML service unavailable; using rule-based detection only",
    );
    return { online: false, detections: [] };
  }
}
