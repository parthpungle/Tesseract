/**
 * Collect one cloud account: inventory → metrics → cost samples.
 * Ported from server/src/collectors/* and the first half of scheduler.ts.
 */
import { DEMO_CREDENTIALS_REF, isBillable, serviceName } from "@tesseract/cloud";
import {
  cloudAccounts,
  costSamples,
  metrics,
  organizations,
  pipelineRuns,
  resources,
} from "@tesseract/db";
import type { ResourceType } from "@tesseract/shared";
import { and, desc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { bucket, type Ctx, toSnapshot, tracked } from "../context";

const CHUNK = 500;

export async function collect(ctx: Ctx, orgId: string, accountId: string) {
  return tracked(ctx, orgId, "collect", accountId, async () => {
    const now = ctx.now();
    const account = await ctx.inOrg(orgId, async (tx) => {
      const [a] = await tx
        .select()
        .from(cloudAccounts)
        .where(and(eq(cloudAccounts.orgId, orgId), eq(cloudAccounts.id, accountId)));
      return a;
    });
    if (!account?.enabled)
      return { skipped: 1, resources: 0, metrics: 0, costSamples: 0, removed: 0 };
    const adapter = ctx.adapterFor(account);
    if (!adapter) throw new Error(`No adapter for account ${accountId}`);

    // Where the previous successful run stopped; first runs backfill history.
    const [prev, known] = await ctx.inOrg(orgId, (tx) =>
      Promise.all([
        tx
          .select({ startedAt: pipelineRuns.startedAt })
          .from(pipelineRuns)
          .where(
            and(
              eq(pipelineRuns.orgId, orgId),
              eq(pipelineRuns.cloudAccountId, accountId),
              eq(pipelineRuns.kind, "collect"),
              eq(pipelineRuns.status, "success"),
            ),
          )
          .orderBy(desc(pipelineRuns.startedAt))
          .limit(1),
        tx
          .select()
          .from(resources)
          .where(
            and(
              eq(resources.orgId, orgId),
              eq(resources.cloudAccountId, accountId),
              ne(resources.status, "DELETED"),
            ),
          ),
      ]),
    );
    const since = prev[0]?.startedAt ?? new Date(now.getTime() - ctx.config.backfillMs);

    // 1. Inventory
    const discovered = await adapter.listResources(known.map(toSnapshot));
    const ids = new Map<string, string>();
    // Gone from a complete inventory = deleted in the cloud.
    const seen = new Set(discovered.map((r) => r.externalId));
    const gone = known.filter((r) => !seen.has(r.externalId)).map((r) => r.id);
    await ctx.inOrg(orgId, async (tx) => {
      for (let i = 0; i < discovered.length; i += CHUNK) {
        const rows = await tx
          .insert(resources)
          .values(
            discovered.slice(i, i + CHUNK).map((r) => ({
              orgId,
              cloudAccountId: accountId,
              externalId: r.externalId,
              resourceType: r.resourceType,
              name: r.name,
              status: r.status,
              region: r.region,
              tags: r.tags,
              hourlyCost: r.hourlyCost,
              instanceType: r.instanceType,
              metadata: r.metadata,
              lastSeen: now,
            })),
          )
          .onConflictDoUpdate({
            target: [resources.orgId, resources.externalId],
            set: {
              cloudAccountId: accountId,
              resourceType: sql`excluded.resource_type`,
              name: sql`excluded.name`,
              status: sql`excluded.status`,
              region: sql`excluded.region`,
              tags: sql`excluded.tags`,
              hourlyCost: sql`excluded.hourly_cost`,
              instanceType: sql`excluded.instance_type`,
              metadata: sql`excluded.metadata`,
              lastSeen: now,
            },
          })
          .returning({ id: resources.id, externalId: resources.externalId });
        for (const r of rows) ids.set(r.externalId, r.id);
      }
      if (gone.length > 0) {
        await tx
          .update(resources)
          .set({ status: "DELETED", hourlyCost: 0 })
          .where(and(eq(resources.orgId, orgId), inArray(resources.id, gone)));
      }
    });

    // 2. Metrics (since is exclusive, so overlapping runs don't duplicate samples)
    const collected = (await adapter.collectMetrics(discovered, since, now)).filter(
      (m) => m.time > since && m.time <= now && ids.has(m.externalId),
    );
    await ctx.inOrg(orgId, async (tx) => {
      for (let i = 0; i < collected.length; i += CHUNK) {
        await tx.insert(metrics).values(
          collected.slice(i, i + CHUNK).map((m) => ({
            time: m.time,
            orgId,
            resourceId: ids.get(m.externalId)!,
            metricName: m.metricName,
            value: m.value,
            unit: m.unit,
          })),
        );
      }
    });

    // 3. Costs: per-resource hourly estimates, plus one daily rollup per service.
    const billable = discovered.filter((r) => isBillable(r.status) && r.hourlyCost > 0);
    const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const byService = new Map<string, { hourly: number; count: number }>();
    for (const r of billable) {
      const s = serviceName(adapter.provider, r.resourceType as ResourceType);
      const cur = byService.get(s) ?? { hourly: 0, count: 0 };
      cur.hourly += r.hourlyCost;
      cur.count++;
      byService.set(s, cur);
    }
    await ctx.inOrg(orgId, async (tx) => {
      if (billable.length > 0) {
        await tx.insert(costSamples).values(
          billable.map((r) => ({
            time: now,
            orgId,
            cloudAccountId: accountId,
            service: serviceName(adapter.provider, r.resourceType as ResourceType),
            resourceId: ids.get(r.externalId)!,
            cost: r.hourlyCost,
            resourceCount: 1,
          })),
        );
      }
      // Today's rollup is a projection that each run refreshes.
      await tx
        .delete(costSamples)
        .where(
          and(
            eq(costSamples.orgId, orgId),
            eq(costSamples.cloudAccountId, accountId),
            isNull(costSamples.resourceId),
            eq(costSamples.time, dayStart),
          ),
        );
      if (byService.size > 0) {
        await tx.insert(costSamples).values(
          [...byService].map(([service, v]) => ({
            time: dayStart,
            orgId,
            cloudAccountId: accountId,
            service,
            resourceId: null,
            cost: Number((v.hourly * 24).toFixed(4)),
            resourceCount: v.count,
          })),
        );
      }
    });

    await ctx.queue.add(
      "detect",
      { orgId },
      { jobId: `detect:${orgId}:${bucket(now, ctx.config.collectIntervalMs)}` },
    );
    return {
      resources: discovered.length,
      metrics: collected.length,
      costSamples: billable.length,
      removed: gone.length,
      skipped: 0,
    };
  });
}

/**
 * Fan-out, every collection interval: one collect per enabled account, plus
 * budgets and intelligence per organization, plus safety sweeps.
 */
export async function tick(ctx: Ctx) {
  const orgs = await ctx.db.select({ id: organizations.id }).from(organizations);
  for (const { id: orgId } of orgs) await scanOrg(ctx, orgId);
  return { orgs: orgs.length };
}

/** Queue collection for one organization's accounts, plus budgets and intelligence. */
export async function scanOrg(ctx: Ctx, orgId: string) {
  const now = ctx.now();
  const b = bucket(now, ctx.config.collectIntervalMs);
  {
    let accounts = await ctx.inOrg(orgId, (tx) =>
      tx
        .select({ id: cloudAccounts.id, enabled: cloudAccounts.enabled })
        .from(cloudAccounts)
        .where(eq(cloudAccounts.orgId, orgId)),
    );
    if (accounts.length === 0 && ctx.config.seedDemoAccounts) {
      accounts = await ctx.inOrg(orgId, (tx) =>
        tx
          .insert(cloudAccounts)
          .values({
            orgId,
            provider: "gcp",
            externalId: "demo-project",
            displayName: "Demo project",
            defaultRegion: "us-central1",
            credentialsRef: DEMO_CREDENTIALS_REF,
          })
          .onConflictDoNothing()
          .returning({ id: cloudAccounts.id, enabled: cloudAccounts.enabled }),
      );
      ctx.logger.info({ orgId }, "created demo cloud account");
    }
    for (const a of accounts.filter((x) => x.enabled)) {
      await ctx.queue.add("collect", { orgId, accountId: a.id }, { jobId: `collect:${a.id}:${b}` });
    }
    await ctx.queue.add("budgets", { orgId }, { jobId: `budgets:${orgId}:${b}` });
    // Intelligence looks at 7 days of data; hourly is plenty.
    await ctx.queue.add(
      "intelligence",
      { orgId },
      { jobId: `intelligence:${orgId}:${bucket(now, 3_600_000)}` },
    );
    return { accounts: accounts.filter((x) => x.enabled).length };
  }
}
