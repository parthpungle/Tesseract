import {
  type AccountRef,
  type CloudAdapter,
  createAdapter,
  DemoAdapter,
  type ResourceSnapshot,
} from "@tesseract/cloud";
import { type Database, pipelineRuns, type resources, type Tx, withOrg } from "@tesseract/db";
import type { NotifyServices } from "@tesseract/notify";
import { and, eq } from "drizzle-orm";
import type { PipelineConfig } from "./config";
import type { RealtimePublisher } from "./events";
import { type MlClient, mlClient } from "./ml";
import type { JobQueue } from "./queue";

/** pino-compatible subset. */
export interface Logger {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

export const consoleLogger: Logger = {
  info: (o, m) => console.log(m ?? "", o),
  warn: (o, m) => console.warn(m ?? "", o),
  error: (o, m) => console.error(m ?? "", o),
};

export const silentLogger: Logger = { info() {}, warn() {}, error() {} };

export interface PipelineDeps {
  db: Database;
  queue: JobQueue;
  publisher: RealtimePublisher;
  config: PipelineConfig;
  logger?: Logger;
  /** Override adapter selection (tests). */
  adapterFor?: (account: AccountRef | null) => CloudAdapter | null;
  fetch?: typeof fetch;
  now?: () => Date;
  /** Slack/Teams/email delivery. Null or absent: no notifications are sent. */
  notify?: NotifyServices | null;
}

export interface Ctx extends Required<Omit<PipelineDeps, "adapterFor" | "notify">> {
  notify: NotifyServices | null;
  /** Null when no ML service is configured. */
  ml: MlClient | null;
  adapterFor: (account: AccountRef | null) => CloudAdapter | null;
  inOrg: <T>(orgId: string, fn: (tx: Tx) => Promise<T>) => Promise<T>;
}

export function makeCtx(deps: PipelineDeps): Ctx {
  const config = deps.config;
  const fetchImpl = deps.fetch ?? fetch;
  return {
    db: deps.db,
    queue: deps.queue,
    publisher: deps.publisher,
    config,
    logger: deps.logger ?? silentLogger,
    fetch: fetchImpl,
    ml: mlClient(config, fetchImpl),
    now: deps.now ?? (() => new Date()),
    notify: deps.notify ?? null,
    inOrg: (orgId, fn) => withOrg(deps.db, orgId, fn),
    adapterFor:
      deps.adapterFor ??
      ((account) => {
        if (account) return createAdapter(account, config.cloudMode);
        // Resources not linked to an account (e.g. migrated from Mongo) can
        // only be "changed" in demo mode, where nothing real is touched.
        return config.cloudMode === "demo" ? new DemoAdapter("unlinked") : null;
      }),
  };
}

type ResourceRow = typeof resources.$inferSelect;

export function toSnapshot(r: ResourceRow): ResourceSnapshot {
  return {
    externalId: r.externalId,
    resourceType: r.resourceType,
    name: r.name ?? r.externalId,
    status: r.status ?? "UNKNOWN",
    region: r.region,
    tags: mergedTags(r),
    hourlyCost: r.hourlyCost,
    instanceType: r.instanceType,
    metadata: r.metadata,
  };
}

/** Legacy rows kept labels in metadata.labels; `tags` wins on conflicts. */
export function mergedTags(r: Pick<ResourceRow, "tags" | "metadata">): Record<string, string> {
  const legacy = r.metadata.labels;
  return {
    ...(legacy && typeof legacy === "object" ? (legacy as Record<string, string>) : {}),
    ...r.tags,
  };
}

/** Bucket id for deduplicating periodic jobs, e.g. one detect per org per interval. */
export function bucket(now: Date, everyMs: number): number {
  return Math.floor(now.getTime() / everyMs);
}

/** Record a job run in `pipeline_runs` and publish its status. */
export async function tracked<T extends Record<string, number>>(
  ctx: Ctx,
  orgId: string,
  kind: string,
  accountId: string | null,
  fn: () => Promise<T>,
): Promise<T> {
  const started = ctx.now();
  const t0 = performance.now();
  const [run] = await ctx.inOrg(orgId, (tx) =>
    tx
      .insert(pipelineRuns)
      .values({ orgId, kind, cloudAccountId: accountId, startedAt: started })
      .returning({ id: pipelineRuns.id }),
  );
  ctx.publisher.publish(orgId, { type: "pipeline.status", data: { kind, status: "running" } });
  const finish = async (
    status: "success" | "failed",
    stats: Record<string, number>,
    error?: string,
  ) => {
    const durationMs = Math.round(performance.now() - t0);
    await ctx.inOrg(orgId, (tx) =>
      tx
        .update(pipelineRuns)
        .set({ status, stats, error: error ?? null, finishedAt: ctx.now(), durationMs })
        .where(and(eq(pipelineRuns.orgId, orgId), eq(pipelineRuns.id, run!.id))),
    );
    ctx.publisher.publish(orgId, {
      type: "pipeline.status",
      data: { kind, status, durationMs, stats },
    });
  };
  try {
    const stats = await fn();
    await finish("success", stats);
    ctx.logger.info({ orgId, kind, ...stats }, `${kind} finished`);
    return stats;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await finish("failed", {}, message).catch(() => undefined);
    ctx.logger.error({ orgId, kind, err: message }, `${kind} failed`);
    throw err;
  }
}
