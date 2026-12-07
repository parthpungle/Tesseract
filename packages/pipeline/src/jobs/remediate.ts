/**
 * Remediation. Replaces server/src/optimizer/engine.ts and actions/*.
 *
 * plan     open anomaly → remediation → guardrails → action row
 *          (auto → approved + execute job; approval → pending_approval +
 *          expiry job; block → rejected with the reason). One action per
 *          anomaly and action type, enforced by the idempotency key.
 * execute  approved → executing → success | failed. Claims the row with a
 *          conditional UPDATE so duplicate jobs can't run an action twice.
 *          Disks are snapshotted before deletion; no snapshot, no delete.
 * rollback success → executing → rolled_back (or back to success on error).
 * expire   pending_approval → expired after the approval TTL.
 *
 * Every status change is appended to action_events.
 */
import type { ResourcePatch } from "@tesseract/cloud";
import {
  actionEvents,
  actions,
  anomalies,
  cloudAccounts,
  organizations,
  policies,
  resources,
  type Tx,
} from "@tesseract/db";
import { evaluateGuardrails, REMEDIATION } from "@tesseract/intelligence";
import type { ActionStatus } from "@tesseract/shared";
import { and, desc, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { type Ctx, mergedTags, toSnapshot, tracked } from "../context";
import type { JobContext, RequestedBy } from "../queue";

const HOURS_PER_MONTH = 730;

type Actor = { type: "system" } | RequestedBy;

async function logEvent(
  tx: Tx,
  orgId: string,
  actionId: string,
  from: ActionStatus | null,
  to: ActionStatus,
  note: string | null,
  actor: Actor = { type: "system" },
) {
  await tx.insert(actionEvents).values({
    orgId,
    actionId,
    fromStatus: from,
    toStatus: to,
    actorType: actor.type,
    actorUserId: actor.type === "user" ? actor.userId : null,
    actorApiKeyId: actor.type === "api_key" ? actor.apiKeyId : null,
    note,
  });
}

/** Rough monthly savings shown on pending actions, before anything runs. */
function projectedMonthlySavings(actionType: string, hourlyCost: number): number {
  return actionType === "stop_instance" || actionType === "delete_disk"
    ? Number((hourlyCost * HOURS_PER_MONTH).toFixed(2))
    : 0;
}

// ─── plan ─────────────────────────────────────────────────────────────────────

export async function plan(ctx: Ctx, orgId: string) {
  return tracked(ctx, orgId, "plan", null, async () => {
    const now = ctx.now();
    const counts = { auto: 0, approval: 0, block: 0, dryRun: 0, skipped: 0 };

    const { open, orgPolicies, rolledBack } = await ctx.inOrg(orgId, async (tx) => {
      const open = await tx
        .select({ anomaly: anomalies, resource: resources })
        .from(anomalies)
        .innerJoin(resources, eq(resources.id, anomalies.resourceId))
        .where(
          and(
            eq(anomalies.orgId, orgId),
            eq(anomalies.resolved, false),
            // "Not an issue" feedback means: don't act on it.
            or(isNull(anomalies.feedback), eq(anomalies.feedback, "confirmed")),
          ),
        )
        .orderBy(desc(anomalies.score));
      const orgPolicies = await tx.select().from(policies).where(eq(policies.orgId, orgId));
      const rolledBack = await tx
        .select({
          resourceId: actions.resourceId,
          actionType: actions.actionType,
          at: sql<Date>`max(${actionEvents.at})`.mapWith((v) => new Date(v)),
        })
        .from(actionEvents)
        .innerJoin(actions, eq(actions.id, actionEvents.actionId))
        .where(and(eq(actionEvents.orgId, orgId), eq(actionEvents.toStatus, "rolled_back")))
        .groupBy(actions.resourceId, actions.actionType);
      return { open, orgPolicies, rolledBack };
    });
    const lastRollback = new Map(rolledBack.map((r) => [`${r.resourceId}|${r.actionType}`, r.at]));

    for (const { anomaly: a, resource: r } of open) {
      const actionType = REMEDIATION[a.anomalyType];
      const idempotencyKey = `anomaly:${a.id}:${actionType}`;
      const d = evaluateGuardrails({
        actionType,
        resource: {
          resourceType: r.resourceType,
          status: r.status,
          tags: mergedTags(r),
          growthRatePctPerDay: r.predictedUsage?.growthRate ?? null,
        },
        confidence: a.score,
        policies: orgPolicies,
        lastRolledBackAt: lastRollback.get(`${r.id}|${actionType}`) ?? null,
        now,
      });
      const status: ActionStatus = ctx.config.dryRun
        ? "dry_run"
        : d.verdict === "auto"
          ? "approved"
          : d.verdict === "approval"
            ? "pending_approval"
            : "rejected";
      const policyReason =
        d.reasons.length > 0
          ? d.reasons.join("; ")
          : "Auto-approved: reversible, allowed by policy, confidence above threshold";

      const actionId = await ctx.inOrg(orgId, async (tx) => {
        const [row] = await tx
          .insert(actions)
          .values({
            orgId,
            anomalyId: a.id,
            resourceId: r.id,
            actionType,
            status,
            policyReason,
            reversible: d.reversible,
            costBeforeHourly: r.hourlyCost,
            savingsMonthlyProjected: projectedMonthlySavings(actionType, r.hourlyCost),
            dryRun: ctx.config.dryRun,
            idempotencyKey,
            requestedAt: now,
            decidedAt: status === "pending_approval" ? null : now,
            details: {
              guardrail: { verdict: d.verdict, checks: d.checks },
              requiresSnapshot: d.requiresSnapshot,
              anomalySeverity: a.severity,
              anomalyScore: a.score,
            },
          })
          .onConflictDoNothing()
          .returning({ id: actions.id });
        if (!row) return null;
        const note =
          status === "rejected" ? `Blocked by guardrails: ${policyReason}` : policyReason;
        await logEvent(tx, orgId, row.id, null, status, note);
        return row.id;
      });
      if (!actionId) {
        counts.skipped++;
        continue;
      }

      if (status === "approved") {
        counts.auto++;
        await ctx.queue.add("execute", { orgId, actionId }, { jobId: `execute:${actionId}` });
      } else if (status === "pending_approval") {
        counts.approval++;
        ctx.publisher.publish(orgId, {
          type: "action.pending",
          data: { actionId, resourceId: r.id, actionType, policyReason },
        });
        await ctx.queue.add(
          "expire-action",
          { orgId, actionId },
          { jobId: `expire:${actionId}`, delayMs: ctx.config.approvalTtlMs, attempts: 1 },
        );
      } else if (status === "rejected") {
        counts.block++;
      } else {
        counts.dryRun++;
      }
    }
    return counts;
  });
}

// ─── execute ──────────────────────────────────────────────────────────────────

async function loadTarget(ctx: Ctx, tx: Tx, orgId: string, resourceId: string) {
  const [row] = await tx
    .select({ resource: resources, account: cloudAccounts })
    .from(resources)
    .leftJoin(cloudAccounts, eq(cloudAccounts.id, resources.cloudAccountId))
    .where(and(eq(resources.orgId, orgId), eq(resources.id, resourceId)));
  if (!row) throw new Error("Resource no longer exists");
  return { resource: row.resource, adapter: ctx.adapterFor(row.account) };
}

function applyPatch(tx: Tx, orgId: string, resourceId: string, patch: ResourcePatch, now: Date) {
  return tx
    .update(resources)
    .set({
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.hourlyCost !== undefined ? { hourlyCost: patch.hourlyCost } : {}),
      ...(patch.tags !== undefined ? { tags: patch.tags } : {}),
      ...(patch.metadata !== undefined ? { metadata: patch.metadata } : {}),
      lastSeen: now,
    })
    .where(and(eq(resources.orgId, orgId), eq(resources.id, resourceId)));
}

const errMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

export async function execute(ctx: Ctx, orgId: string, actionId: string, job: JobContext) {
  const now = ctx.now();
  const claimed = await ctx.inOrg(orgId, async (tx) => {
    const [a] = await tx
      .update(actions)
      .set({ status: "executing" })
      .where(
        and(eq(actions.orgId, orgId), eq(actions.id, actionId), eq(actions.status, "approved")),
      )
      .returning();
    if (a) await logEvent(tx, orgId, a.id, "approved", "executing", `Attempt ${job.attempt}`);
    return a;
  });
  if (!claimed) return { skipped: true };

  try {
    const { resource, adapter } = await ctx.inOrg(orgId, (tx) =>
      loadTarget(ctx, tx, orgId, claimed.resourceId),
    );
    if (!adapter) throw new Error("Resource isn't linked to a cloud account Tesseract can act on");
    const snap = toSnapshot(resource);

    let snapshot: Record<string, unknown> | undefined;
    if (claimed.actionType === "delete_disk") {
      // No snapshot, no delete: a failure here fails the action.
      const s = await adapter.snapshotDisk(snap);
      snapshot = { snapshotId: s.snapshotId, ...s.details };
    }
    const outcome = await adapter.execute(claimed.actionType, snap, {
      maxInstances: ctx.config.maxFunctionInstances,
    });
    const savingsHourly = outcome.costBeforeHourly - outcome.costAfterHourly;
    const savingsMonthly = Number((savingsHourly * HOURS_PER_MONTH).toFixed(2));

    await ctx.inOrg(orgId, async (tx) => {
      await tx
        .update(actions)
        .set({
          status: "success",
          executedAt: ctx.now(),
          costBeforeHourly: outcome.costBeforeHourly,
          costAfterHourly: outcome.costAfterHourly,
          savingsHourly,
          savingsMonthlyProjected: savingsMonthly,
          stateBefore: { ...outcome.stateBefore, ...(snapshot ? { snapshot } : {}) },
          details: {
            ...claimed.details,
            ...outcome.details,
            message: outcome.message,
            mode: adapter.mode,
            ...(snapshot ? { snapshot } : {}),
          },
        })
        .where(and(eq(actions.orgId, orgId), eq(actions.id, actionId)));
      await applyPatch(tx, orgId, resource.id, outcome.resourcePatch, now);
      if (claimed.anomalyId) {
        await tx
          .update(anomalies)
          .set({ resolved: true, resolvedAt: ctx.now(), resolvedBy: claimed.actionType })
          .where(and(eq(anomalies.orgId, orgId), eq(anomalies.id, claimed.anomalyId)));
      }
      await logEvent(tx, orgId, actionId, "executing", "success", outcome.message);
    });
    ctx.publisher.publish(orgId, {
      type: "action.completed",
      data: {
        actionId,
        resourceId: resource.id,
        actionType: claimed.actionType,
        savingsMonthly,
      },
    });
    return { success: true };
  } catch (err) {
    const message = errMessage(err);
    const retry = job.attempt < job.maxAttempts;
    await ctx.inOrg(orgId, async (tx) => {
      await tx
        .update(actions)
        .set(
          retry
            ? { status: "approved" }
            : { status: "failed", details: { ...claimed.details, error: message } },
        )
        .where(and(eq(actions.orgId, orgId), eq(actions.id, actionId)));
      await logEvent(
        tx,
        orgId,
        actionId,
        "executing",
        retry ? "approved" : "failed",
        retry ? `Attempt ${job.attempt} failed, will retry: ${message}` : message,
      );
    });
    if (retry) throw err;
    ctx.publisher.publish(orgId, {
      type: "action.updated",
      data: { actionId, status: "failed", message },
    });
    return { success: false };
  }
}

// ─── rollback ─────────────────────────────────────────────────────────────────

export async function rollback(
  ctx: Ctx,
  orgId: string,
  actionId: string,
  requestedBy: RequestedBy | string | null,
) {
  // Plain strings are user ids from jobs queued before API keys existed.
  const actor: Actor =
    typeof requestedBy === "string"
      ? { type: "user", userId: requestedBy }
      : (requestedBy ?? { type: "system" });
  const claimed = await ctx.inOrg(orgId, async (tx) => {
    const [a] = await tx
      .update(actions)
      .set({ status: "executing" })
      .where(
        and(
          eq(actions.orgId, orgId),
          eq(actions.id, actionId),
          eq(actions.status, "success"),
          eq(actions.reversible, true),
          eq(actions.dryRun, false),
        ),
      )
      .returning();
    if (a) await logEvent(tx, orgId, a.id, "success", "executing", "Rollback started", actor);
    return a;
  });
  if (!claimed) return { skipped: true };

  try {
    const { resource, adapter } = await ctx.inOrg(orgId, (tx) =>
      loadTarget(ctx, tx, orgId, claimed.resourceId),
    );
    if (!adapter) throw new Error("Resource isn't linked to a cloud account Tesseract can act on");
    const snap = toSnapshot(resource);
    const out = await adapter.rollback(claimed.actionType, snap, claimed.stateBefore ?? {});
    await ctx.inOrg(orgId, async (tx) => {
      await tx
        .update(actions)
        .set({
          status: "rolled_back",
          details: {
            ...claimed.details,
            rolledBackAt: ctx.now().toISOString(),
            rollbackMessage: out.message,
          },
        })
        .where(and(eq(actions.orgId, orgId), eq(actions.id, actionId)));
      await applyPatch(tx, orgId, resource.id, out.resourcePatch, ctx.now());
      await logEvent(tx, orgId, actionId, "executing", "rolled_back", out.message, actor);
    });
    ctx.publisher.publish(orgId, {
      type: "action.updated",
      data: { actionId, status: "rolled_back", message: out.message },
    });
    return { success: true };
  } catch (err) {
    const message = errMessage(err);
    await ctx.inOrg(orgId, async (tx) => {
      await tx
        .update(actions)
        .set({ status: "success", details: { ...claimed.details, rollbackError: message } })
        .where(and(eq(actions.orgId, orgId), eq(actions.id, actionId)));
      await logEvent(
        tx,
        orgId,
        actionId,
        "executing",
        "success",
        `Rollback failed: ${message}`,
        actor,
      );
    });
    ctx.publisher.publish(orgId, {
      type: "action.updated",
      data: { actionId, status: "success", message: `Rollback failed: ${message}` },
    });
    return { success: false };
  }
}

// ─── expiry & safety sweeps ───────────────────────────────────────────────────

async function expireWhere(ctx: Ctx, orgId: string, ids: string[] | null) {
  const cutoff = new Date(ctx.now().getTime() - ctx.config.approvalTtlMs);
  const expired = await ctx.inOrg(orgId, async (tx) => {
    const rows = await tx
      .update(actions)
      .set({ status: "expired", decidedAt: ctx.now() })
      .where(
        and(
          eq(actions.orgId, orgId),
          eq(actions.status, "pending_approval"),
          lt(actions.requestedAt, new Date(cutoff.getTime() + 1_000)),
          ids ? inArray(actions.id, ids) : undefined,
        ),
      )
      .returning({ id: actions.id });
    for (const r of rows) {
      await logEvent(
        tx,
        orgId,
        r.id,
        "pending_approval",
        "expired",
        "No decision within the approval window",
      );
    }
    return rows;
  });
  for (const r of expired) {
    ctx.publisher.publish(orgId, {
      type: "action.updated",
      data: { actionId: r.id, status: "expired" },
    });
  }
  return expired.length;
}

export const expireAction = (ctx: Ctx, orgId: string, actionId: string) =>
  expireWhere(ctx, orgId, [actionId]);

/**
 * Runs with every tick: expires overdue approvals whose delayed job was lost,
 * and re-queues approved actions that never started (e.g. the API approved
 * while no worker was running).
 */
export async function sweep(ctx: Ctx) {
  const orgs = await ctx.db.select({ id: organizations.id }).from(organizations);
  let expired = 0;
  let requeued = 0;
  const stale = new Date(ctx.now().getTime() - 60_000);
  for (const { id: orgId } of orgs) {
    expired += await expireWhere(ctx, orgId, null);
    const approved = await ctx.inOrg(orgId, (tx) =>
      tx
        .select({ id: actions.id })
        .from(actions)
        .where(
          and(
            eq(actions.orgId, orgId),
            eq(actions.status, "approved"),
            lt(sql`coalesce(${actions.decidedAt}, ${actions.requestedAt})`, stale),
          ),
        ),
    );
    for (const a of approved) {
      await ctx.queue.add("execute", { orgId, actionId: a.id }, { jobId: `execute:${a.id}` });
      requeued++;
    }
  }
  return { expired, requeued };
}
