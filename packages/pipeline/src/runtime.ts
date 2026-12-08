/**
 * Wires the jobs to a queue.
 *
 *  - `createPipeline(deps)` is the consumer side (apps/worker, or the API
 *    with an embedded worker): job handlers plus the repeat schedules.
 *  - `pipelineClient(queue)` is the producer side the API uses to request
 *    scans, executions, rollbacks and simulations.
 */

import { organizations } from "@tesseract/db";
import { traceJob } from "@tesseract/telemetry";
import { type Ctx, makeCtx, type PipelineDeps } from "./context";
import { collect, scanOrg, tick } from "./jobs/collect";
import { detect } from "./jobs/detect";
import { checkBudgets, prune, runIntelligence } from "./jobs/governance";
import { type NotifyEvent, notify, notifyingPublisher } from "./jobs/notify";
import { execute, expireAction, plan, rollback, sweep } from "./jobs/remediate";
import type { JobHandler, JobHandlers, JobName, JobQueue, RequestedBy } from "./queue";
import { type SimulationScenario, simulate } from "./simulation";

const PRUNE_EVERY_MS = 6 * 3_600_000;

export function createHandlers(ctx: Ctx): JobHandlers {
  return {
    tick: async () => ({ ...(await tick(ctx)), ...(await sweep(ctx)) }),
    scan: ({ orgId }) => scanOrg(ctx, orgId),
    collect: ({ orgId, accountId }) => collect(ctx, orgId, accountId),
    detect: ({ orgId }) => detect(ctx, orgId),
    plan: ({ orgId }) => plan(ctx, orgId),
    execute: ({ orgId, actionId }, job) => execute(ctx, orgId, actionId, job),
    rollback: ({ orgId, actionId, requestedBy }) => rollback(ctx, orgId, actionId, requestedBy),
    "expire-action": ({ orgId, actionId }) => expireAction(ctx, orgId, actionId),
    budgets: ({ orgId }) => checkBudgets(ctx, orgId),
    intelligence: ({ orgId }) => runIntelligence(ctx, orgId),
    simulate: ({ orgId, scenario, trigger }) => simulate(ctx, orgId, scenario, trigger),
    "simulate-tick": async () => {
      const orgs = await ctx.db.select({ id: organizations.id }).from(organizations);
      for (const { id } of orgs) {
        await ctx.queue.add(
          "simulate",
          { orgId: id, scenario: null, trigger: "auto" },
          { attempts: 1 },
        );
      }
      return { orgs: orgs.length };
    },
    prune: () => prune(ctx),
    notify: ({ orgId, event }, job) => notify(ctx, orgId, event, job),
  };
}

/**
 * Every handler wrapped in a span plus a duration metric, and an error
 * report when its last attempt fails. No-ops unless telemetry was started.
 */
export function instrumentHandlers(handlers: JobHandlers): JobHandlers {
  return Object.fromEntries(
    Object.entries(handlers).map(([name, handler]) => [
      name,
      traceJob(name, handler as JobHandler<JobName>),
    ]),
  ) as JobHandlers;
}

export function createPipeline(deps: PipelineDeps) {
  const logger = deps.logger;
  const ctx = makeCtx(
    deps.notify
      ? {
          ...deps,
          // Events that channels care about also queue a notify job.
          publisher: notifyingPublisher(deps.publisher, deps.queue, (err) =>
            logger?.warn({ err: String(err) }, "could not queue notification"),
          ),
        }
      : deps,
  );
  const handlers = createHandlers(ctx);
  return {
    ctx,
    handlers,
    /** Start consuming jobs and register the schedules. */
    async start({ runNow = true }: { runNow?: boolean } = {}) {
      ctx.queue.process(instrumentHandlers(handlers));
      await ctx.queue.repeat("tick", {}, ctx.config.collectIntervalMs, "tick");
      await ctx.queue.repeat("prune", {}, PRUNE_EVERY_MS, "prune");
      if (ctx.config.simulationIntervalMs) {
        await ctx.queue.repeat(
          "simulate-tick",
          {},
          ctx.config.simulationIntervalMs,
          "simulate-tick",
        );
      }
      if (runNow) await ctx.queue.add("tick", {}, { jobId: `tick:start:${Date.now()}` });
      ctx.logger.info(
        {
          cloudMode: ctx.config.cloudMode,
          collectIntervalMs: ctx.config.collectIntervalMs,
          ml: ctx.config.mlServiceUrl ?? "off",
          dryRun: ctx.config.dryRun,
        },
        "pipeline started",
      );
    },
  };
}

export type Pipeline = ReturnType<typeof createPipeline>;

export function pipelineClient(queue: JobQueue) {
  return {
    scan: (orgId: string) => queue.add("scan", { orgId }, { jobId: `scan:${orgId}` }),
    execute: (orgId: string, actionId: string) =>
      queue.add("execute", { orgId, actionId }, { jobId: `execute:${actionId}` }),
    rollback: (orgId: string, actionId: string, requestedBy: RequestedBy | null) =>
      queue.add(
        "rollback",
        { orgId, actionId, requestedBy },
        { jobId: `rollback:${actionId}`, attempts: 1 },
      ),
    simulate: (orgId: string, scenario: SimulationScenario | null) =>
      queue.add("simulate", { orgId, scenario, trigger: "manual" }, { attempts: 1 }),
    /** Send or refresh notifications, e.g. after a decision made in the web app. */
    notify: (orgId: string, event: NotifyEvent) =>
      queue.add("notify", { orgId, event }, { attempts: 4, backoffMs: 10_000 }),
  };
}

export type PipelineClient = ReturnType<typeof pipelineClient>;
