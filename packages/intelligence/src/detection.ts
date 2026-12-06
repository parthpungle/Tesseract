/**
 * Anomaly detection helpers shared by the worker.
 *
 * - A deterministic rule layer (idle VM, runaway function, unattached disk,
 *   traffic and cost spikes) that runs with or without the ML service. It
 *   compares the recent window against the resource's own baseline (z-score
 *   plus a minimum ratio), which keeps one-off blips from firing.
 * - Severity, description and remediation mapping, ported from
 *   server/src/anomaly/client.ts and server/src/optimizer/engine.ts.
 * - `mergeDetections` combines ML and rule results per (resource, type).
 *
 * Pure: callers load the metric series.
 */
import type { ActionType, AnomalyType, ResourceType, Severity } from "@cloudsnip/shared";

export interface DetectionThresholds {
  idleCpuPercent: number;
  idleDurationMinutes: number;
  functionSpikeMultiplier: number;
  /** Detections scoring below this are dropped. */
  anomalyScoreThreshold: number;
  /** Width of the "recent" window compared against the baseline. */
  recentWindowMinutes: number;
  /** Minimum z-score for spike rules. */
  spikeZScore: number;
}

export const DEFAULT_THRESHOLDS: DetectionThresholds = {
  idleCpuPercent: 5,
  idleDurationMinutes: 30,
  functionSpikeMultiplier: 10,
  anomalyScoreThreshold: 0.6,
  recentWindowMinutes: 30,
  spikeZScore: 3,
};

/** One aligned sample (5-minute bucket) of a resource's metrics. Missing metrics are undefined. */
export interface MetricPoint {
  time: Date;
  cpu?: number;
  invocations?: number;
  networkIn?: number;
  networkOut?: number;
  /** Estimated hourly cost at this time. */
  cost?: number;
}

export interface ResourceSeries {
  resourceId: string;
  resourceType: ResourceType;
  status: string | null;
  hourlyCost: number;
  /** Sorted oldest → newest. */
  points: MetricPoint[];
}

export type DetectionSource = "ml" | "rules" | "ml+rules";

export interface Detection {
  resourceId: string;
  anomalyType: AnomalyType;
  /** 0..1 */
  score: number;
  contributingFactors: string[];
  latestMetrics: Record<string, number>;
  /** When the anomalous behaviour started, as far as the data shows. Feeds detection-latency KPIs. */
  observedAt: Date;
  source: DetectionSource;
}

const clamp01 = (n: number) => Math.max(0, Math.min(1, n));
const mean = (xs: number[]) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : 0);
function stdDev(xs: number[]): number {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return Math.sqrt(mean(xs.map((x) => (x - m) ** 2)));
}
function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

function latestMetrics(p: MetricPoint | undefined, hourlyCost: number): Record<string, number> {
  const out: Record<string, number> = { estimated_hourly_cost: p?.cost ?? hourlyCost };
  if (p?.cpu !== undefined) out.cpu_utilization = p.cpu;
  if (p?.invocations !== undefined) out.invocation_count = p.invocations;
  if (p?.networkIn !== undefined) out.network_in = p.networkIn;
  if (p?.networkOut !== undefined) out.network_out = p.networkOut;
  return out;
}

interface Split {
  baseline: MetricPoint[];
  recent: MetricPoint[];
}
function split(points: MetricPoint[], now: Date, minutes: number): Split {
  const cut = now.getTime() - minutes * 60_000;
  return {
    baseline: points.filter((p) => p.time.getTime() < cut),
    recent: points.filter((p) => p.time.getTime() >= cut),
  };
}

/**
 * Spike test: the recent mean must sit `z` standard deviations above the
 * baseline mean AND be `minRatio` times larger. The ratio guard stops flat,
 * low-variance baselines from turning tiny wobbles into huge z-scores.
 */
function spike(
  baseline: number[],
  recent: number[],
  z: number,
  minRatio: number,
): { ratio: number; z: number } | null {
  if (baseline.length < 4 || recent.length < 2) return null;
  const b = mean(baseline);
  const r = mean(recent);
  if (r <= 0) return null;
  const sd = stdDev(baseline);
  const ratio = b > 0 ? r / b : Number.POSITIVE_INFINITY;
  const zs = sd > 0 ? (r - b) / sd : ratio === Number.POSITIVE_INFINITY ? z + 1 : 0;
  if (ratio < minRatio || zs < z) return null;
  return { ratio, z: zs };
}

function firstOf(points: MetricPoint[], now: Date): Date {
  return points[0]?.time ?? now;
}

export function detectRuleAnomalies(
  series: ResourceSeries,
  now: Date = new Date(),
  t: DetectionThresholds = DEFAULT_THRESHOLDS,
): Detection[] {
  const out: Detection[] = [];
  const pts = series.points;
  const last = pts.at(-1);
  const status = (series.status ?? "").toUpperCase();
  const base = {
    resourceId: series.resourceId,
    latestMetrics: latestMetrics(last, series.hourlyCost),
    source: "rules" as const,
  };

  // Unattached disk: a fact from inventory, not a statistical guess.
  if (series.resourceType === "disk" && status === "UNATTACHED") {
    out.push({
      ...base,
      anomalyType: "unused_volume",
      score: 0.9,
      contributingFactors: ["disk has no attached instance"],
      observedAt: now,
    });
  }

  if (series.resourceType === "compute" && status === "RUNNING") {
    // Idle: every CPU sample over the idle window is under the threshold,
    // and the samples actually cover the window.
    const { recent: idleWindow } = split(pts, now, t.idleDurationMinutes);
    const cpu = idleWindow.filter((p) => p.cpu !== undefined);
    const coverStart = now.getTime() - (t.idleDurationMinutes - 10) * 60_000;
    if (
      cpu.length >= 3 &&
      cpu[0]!.time.getTime() <= coverStart &&
      cpu.every((p) => (p.cpu ?? 0) < t.idleCpuPercent)
    ) {
      const avg = mean(cpu.map((p) => p.cpu!));
      out.push({
        ...base,
        anomalyType: "idle_instance",
        score: clamp01(0.7 + 0.3 * (1 - avg / t.idleCpuPercent)),
        contributingFactors: [
          `CPU averaged ${avg.toFixed(1)}% for ${t.idleDurationMinutes}+ minutes (threshold ${t.idleCpuPercent}%)`,
        ],
        observedAt: firstOf(cpu, now),
      });
    }

    const { baseline, recent } = split(pts, now, t.recentWindowMinutes);
    const net = (p: MetricPoint) => (p.networkIn ?? 0) + (p.networkOut ?? 0);
    const traffic = spike(baseline.map(net), recent.map(net), t.spikeZScore, 5);
    if (traffic) {
      out.push({
        ...base,
        anomalyType: "traffic_spike",
        score: clamp01(0.65 + 0.05 * Math.min(6, traffic.z - t.spikeZScore)),
        contributingFactors: [
          `network traffic ${Number.isFinite(traffic.ratio) ? `${traffic.ratio.toFixed(1)}×` : "far above"} baseline (z=${traffic.z.toFixed(1)})`,
        ],
        observedAt: firstOf(recent, now),
      });
    }
  }

  if (series.resourceType === "cloud_function") {
    const { baseline, recent } = split(pts, now, t.recentWindowMinutes);
    const b = median(baseline.map((p) => p.invocations ?? 0));
    const r = mean(recent.map((p) => p.invocations ?? 0));
    const ratio = b > 0 ? r / b : r > 0 ? Number.POSITIVE_INFINITY : 0;
    if (
      baseline.length >= 4 &&
      recent.length >= 2 &&
      r >= 100 &&
      ratio >= t.functionSpikeMultiplier
    ) {
      const over = Number.isFinite(ratio) ? ratio / t.functionSpikeMultiplier : 4;
      out.push({
        ...base,
        anomalyType: "runaway_function",
        score: clamp01(0.7 + 0.1 * Math.log2(over)),
        contributingFactors: [
          `invocations ${Number.isFinite(ratio) ? `${ratio.toFixed(0)}×` : "far above"} the baseline median`,
        ],
        observedAt: firstOf(recent, now),
      });
    }
  }

  {
    const { baseline, recent } = split(pts, now, t.recentWindowMinutes);
    const costs = (xs: MetricPoint[]) => xs.filter((p) => p.cost !== undefined).map((p) => p.cost!);
    const c = spike(costs(baseline), costs(recent), t.spikeZScore, 2);
    if (c) {
      out.push({
        ...base,
        anomalyType: "cost_spike",
        score: clamp01(0.7 + 0.05 * Math.min(5, c.z - t.spikeZScore)),
        contributingFactors: [
          `hourly cost ${Number.isFinite(c.ratio) ? `${c.ratio.toFixed(1)}×` : "far above"} baseline (z=${c.z.toFixed(1)})`,
        ],
        observedAt: firstOf(recent, now),
      });
    }
  }

  return out.filter((d) => d.score >= t.anomalyScoreThreshold);
}

/** Combine ML and rule detections: one per (resource, type), highest score wins, factors merged. */
export function mergeDetections(...groups: Detection[][]): Detection[] {
  const byKey = new Map<string, Detection>();
  for (const d of groups.flat()) {
    const key = `${d.resourceId}|${d.anomalyType}`;
    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, { ...d, contributingFactors: [...d.contributingFactors] });
      continue;
    }
    const best = d.score > prev.score ? d : prev;
    byKey.set(key, {
      ...best,
      contributingFactors: [...new Set([...prev.contributingFactors, ...d.contributingFactors])],
      observedAt: new Date(Math.min(prev.observedAt.getTime(), d.observedAt.getTime())),
      source: prev.source === d.source ? prev.source : "ml+rules",
    });
  }
  return [...byKey.values()].sort((a, b) => b.score - a.score);
}

// ─── Severity, description, remediation ──────────────────────────────────────

const SEVERITY: Record<AnomalyType, (s: number) => Severity> = {
  idle_instance: (s) => (s > 0.9 ? "high" : s > 0.7 ? "medium" : "low"),
  runaway_function: (s) => (s > 0.85 ? "critical" : s > 0.7 ? "high" : "medium"),
  cost_spike: (s) => (s > 0.9 ? "critical" : s > 0.75 ? "high" : "medium"),
  traffic_spike: (s) => (s > 0.85 ? "high" : s > 0.7 ? "medium" : "low"),
  unused_volume: () => "medium",
  untagged_resource: () => "low",
  usage_anomaly: (s) => (s > 0.8 ? "high" : "medium"),
};

export function severityFor(type: AnomalyType, score: number): Severity {
  return SEVERITY[type](score);
}

export function describeDetection(d: Detection, label: string): string {
  const m = d.latestMetrics;
  const head: Record<AnomalyType, string> = {
    idle_instance: `VM ${label} is idle — CPU at ${(m.cpu_utilization ?? 0).toFixed(1)}%`,
    runaway_function: `Cloud Function ${label} invocation spike — ${(m.invocation_count ?? 0).toFixed(0)} invocations`,
    cost_spike: `Cost spike on ${label} — $${(m.estimated_hourly_cost ?? 0).toFixed(4)}/hr`,
    traffic_spike: `Traffic surge on ${label} — ${((m.network_in ?? 0) / 1e6).toFixed(1)} MB/s in, ${((m.network_out ?? 0) / 1e6).toFixed(1)} MB/s out`,
    unused_volume: `Unattached disk ${label} — no users, accruing storage cost for zero utility`,
    untagged_resource: `${label} is missing required labels`,
    usage_anomaly: `Anomaly on ${label} (score: ${d.score.toFixed(2)})`,
  };
  const parts = [head[d.anomalyType]];
  if (d.contributingFactors.length > 0) {
    parts.push(`Contributing factors: ${d.contributingFactors.join(", ")}`);
  }
  return parts.join(". ");
}

/** Remediation for each anomaly type. Spikes only get labelled for review. */
export const REMEDIATION: Record<AnomalyType, ActionType> = {
  idle_instance: "stop_instance",
  runaway_function: "cap_instances",
  unused_volume: "delete_disk",
  untagged_resource: "label_resource",
  traffic_spike: "label_resource",
  cost_spike: "label_resource",
  usage_anomaly: "label_resource",
};
