/**
 * Anomaly simulator. Ported from server/src/simulation/anomaly-simulator.ts.
 *
 * Writes a realistic baseline plus an anomalous last half hour into
 * `metrics` / `cost_samples` for one matching resource, records a
 * simulation event, and queues detection. Nothing is changed in a real
 * cloud; the remediation that follows goes through the normal guardrails.
 *
 * The anomaly window replaces whatever samples that resource already had for
 * the same metrics, so averaging with collected data can't hide it.
 */
import { costSamples, metrics, resources, simulationEvents } from "@cloudsnip/db";
import type { ResourceType } from "@cloudsnip/shared";
import { and, eq, gt, inArray, isNotNull, ne } from "drizzle-orm";
import type { Ctx } from "./context";

export const SIMULATION_SCENARIOS = {
  idle_instance:
    "Inject near-zero CPU metrics for a running VM. Triggers idle-instance detection → guardrails decide whether the VM is stopped.",
  runaway_function:
    "Inject a 30× invocation-count spike for a Cloud Function. Triggers runaway-function detection → max instances get capped.",
  orphan_disk:
    "Detach a disk (in CloudSnip's records). Triggers unused-volume detection → deletion is proposed and always needs approval.",
  traffic_spike:
    "Inject a 25× network-traffic surge on a VM. Triggers traffic-spike detection → resource gets labelled for review.",
  cost_spike:
    "Inflate a resource's hourly cost 4.5× for the last half hour. Triggers cost-spike detection → resource labelled for review.",
} as const;
export type SimulationScenario = keyof typeof SIMULATION_SCENARIOS;
export const SIMULATION_SCENARIO_IDS = Object.keys(SIMULATION_SCENARIOS) as [
  SimulationScenario,
  ...SimulationScenario[],
];

const STEP_MS = 5 * 60_000;
const BASELINE_POINTS = 18; // 90 minutes before the anomaly window
const ANOMALY_POINTS = 6; // the last 30 minutes

interface Target {
  types: ResourceType[];
  statuses?: string[];
  needsCost?: boolean;
}
const TARGETS: Record<SimulationScenario, Target> = {
  idle_instance: { types: ["compute"], statuses: ["RUNNING"] },
  runaway_function: { types: ["cloud_function"] },
  orphan_disk: { types: ["disk"], statuses: ["attached", "unattached"] },
  traffic_spike: { types: ["compute"], statuses: ["RUNNING"] },
  cost_spike: { types: ["compute", "disk"], needsCost: true },
};

/** [metric, baseline, anomaly] */
const PROFILES: Partial<Record<SimulationScenario, [string, number, number][]>> = {
  idle_instance: [["cpuutilization", 35, 0.8]],
  runaway_function: [["invocations", 100, 3_000]],
  traffic_spike: [
    ["networkin", 1e6, 25e6],
    ["networkout", 6e5, 15e6],
  ],
};

export interface SimulationResult {
  eventId: string;
  scenario: SimulationScenario;
  resourceExternalId: string;
  resourceName: string;
  injectedPoints: number;
  description: string;
}

export async function simulate(
  ctx: Ctx,
  orgId: string,
  requested: SimulationScenario | null,
  trigger: "auto" | "manual",
  random: () => number = Math.random,
): Promise<SimulationResult | null> {
  const now = ctx.now();
  const order = requested ? [requested] : [...SIMULATION_SCENARIO_IDS].sort(() => random() - 0.5);

  for (const scenario of order) {
    const t = TARGETS[scenario];
    const candidates = await ctx.inOrg(orgId, (tx) =>
      tx
        .select()
        .from(resources)
        .where(
          and(
            eq(resources.orgId, orgId),
            inArray(resources.resourceType, t.types),
            ne(resources.status, "DELETED"),
            t.statuses ? inArray(resources.status, t.statuses) : undefined,
            t.needsCost ? gt(resources.hourlyCost, 0) : undefined,
          ),
        ),
    );
    const target = candidates[Math.floor(random() * candidates.length)];
    if (!target) continue;

    const windowStart = new Date(now.getTime() - ANOMALY_POINTS * STEP_MS);
    const times = (count: number, endOffset: number) =>
      Array.from(
        { length: count },
        (_, i) => new Date(now.getTime() - (endOffset + count - 1 - i) * STEP_MS),
      );
    const baseTimes = times(BASELINE_POINTS, ANOMALY_POINTS);
    const spikeTimes = times(ANOMALY_POINTS, 0);
    const jitter = (v: number) => v * (0.92 + 0.16 * random());
    let injected = 0;
    let description: string;

    await ctx.inOrg(orgId, async (tx) => {
      const profile = PROFILES[scenario];
      if (profile) {
        const names = profile.map(([m]) => m);
        await tx
          .delete(metrics)
          .where(
            and(
              eq(metrics.orgId, orgId),
              eq(metrics.resourceId, target.id),
              inArray(metrics.metricName, names),
              gt(metrics.time, new Date(baseTimes[0]!.getTime() - STEP_MS)),
            ),
          );
        const rows = profile.flatMap(([metricName, base, spike]) => [
          ...baseTimes.map((time) => ({ time, metricName, value: jitter(base) })),
          ...spikeTimes.map((time) => ({ time, metricName, value: jitter(spike) })),
        ]);
        await tx
          .insert(metrics)
          .values(rows.map((r) => ({ ...r, orgId, resourceId: target.id, unit: null })));
        injected = rows.length;
      }
      if (scenario === "cost_spike") {
        await tx
          .delete(costSamples)
          .where(
            and(
              eq(costSamples.orgId, orgId),
              eq(costSamples.resourceId, target.id),
              isNotNull(costSamples.resourceId),
              gt(costSamples.time, new Date(baseTimes[0]!.getTime() - STEP_MS)),
            ),
          );
        const service = target.resourceType === "disk" ? "Persistent Disk" : "Compute Engine";
        const rows = [
          ...baseTimes.map((time) => ({ time, cost: jitter(target.hourlyCost) })),
          ...spikeTimes.map((time) => ({ time, cost: target.hourlyCost * 4.5 })),
        ];
        await tx.insert(costSamples).values(
          rows.map((r) => ({
            ...r,
            orgId,
            cloudAccountId: target.cloudAccountId,
            service,
            resourceId: target.id,
            resourceCount: 1,
          })),
        );
        injected = rows.length;
      }
      if (scenario === "orphan_disk") {
        await tx
          .update(resources)
          .set({ status: "unattached", metadata: { ...target.metadata, users: [] } })
          .where(and(eq(resources.orgId, orgId), eq(resources.id, target.id)));
      }
    });

    const name = target.name ?? target.externalId;
    description = `${SIMULATION_SCENARIOS[scenario].split(".")[0]} on ${name} (${trigger}).`;
    const [event] = await ctx.inOrg(orgId, (tx) =>
      tx
        .insert(simulationEvents)
        .values({
          orgId,
          scenario,
          resourceExternalId: target.externalId,
          resourceName: name,
          injectedPoints: injected,
          cloudActionTaken: false,
          description,
          triggeredBy: trigger,
          triggeredAt: now,
        })
        .returning({ id: simulationEvents.id }),
    );
    ctx.publisher.publish(orgId, {
      type: "simulation.triggered",
      data: { eventId: event!.id, scenario, resourceExternalId: target.externalId },
    });
    await ctx.queue.add("detect", { orgId }, { jobId: `detect:sim:${event!.id}` });
    ctx.logger.info({ orgId, scenario, resource: name, windowStart }, "simulation injected");
    return {
      eventId: event!.id,
      scenario,
      resourceExternalId: target.externalId,
      resourceName: name,
      injectedPoints: injected,
      description,
    };
  }
  ctx.logger.warn({ orgId, requested }, "no resource matches the simulation scenario");
  return null;
}
