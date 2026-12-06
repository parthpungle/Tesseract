import { actionEvents, actions, resources, type Tx } from "@cloudsnip/db";
import { ActionStatus, ActionType } from "@cloudsnip/shared";
import { and, asc, count, desc, eq, sql } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import type { Actor } from "../auth/authenticator";
import { conflict, notFound, requireJobs } from "../lib/http-errors";
import { ResourceRef, resourceRefColumns } from "../lib/resources";
import { num } from "../lib/sql";
import { ErrorResponse, errors, IdParams, IsoDate, ListQuery } from "../schemas";

export const ActionDto = z
  .object({
    id: z.uuid(),
    anomalyId: z.uuid().nullable(),
    resource: ResourceRef,
    actionType: ActionType,
    status: ActionStatus,
    policyReason: z.string().nullable(),
    reversible: z.boolean(),
    costBeforeHourly: z.number().nullable(),
    costAfterHourly: z.number().nullable(),
    savingsHourly: z.number().nullable(),
    savingsMonthlyProjected: z.number().nullable(),
    details: z.record(z.string(), z.unknown()),
    dryRun: z.boolean(),
    requestedAt: IsoDate,
    decidedAt: IsoDate.nullable(),
    /** User who approved or rejected it (null for policy, API key or system decisions). */
    decidedBy: z.uuid().nullable(),
    executedAt: IsoDate.nullable(),
    canApprove: z.boolean(),
    canRollback: z.boolean(),
  })
  .meta({ id: "Action" });

const ActionEventDto = z
  .object({
    id: z.uuid(),
    at: IsoDate,
    fromStatus: ActionStatus.nullable(),
    toStatus: ActionStatus,
    actorType: z.enum(["system", "user", "api_key", "slack", "teams"]),
    actorUserId: z.uuid().nullable(),
    actorApiKeyId: z.uuid().nullable(),
    note: z.string().nullable(),
  })
  .meta({ id: "ActionEvent" });

const DecisionBody = z.object({ note: z.string().max(1000).optional() });

type ActionRow = typeof actions.$inferSelect;
type Ref = z.output<typeof ResourceRef>;

function toDto(a: ActionRow, resource: Ref): z.output<typeof ActionDto> {
  return {
    id: a.id,
    anomalyId: a.anomalyId,
    resource,
    actionType: a.actionType,
    status: a.status,
    policyReason: a.policyReason,
    reversible: a.reversible,
    costBeforeHourly: a.costBeforeHourly,
    costAfterHourly: a.costAfterHourly,
    savingsHourly: a.savingsHourly,
    savingsMonthlyProjected: a.savingsMonthlyProjected,
    details: a.details,
    dryRun: a.dryRun,
    requestedAt: a.requestedAt,
    decidedAt: a.decidedAt,
    decidedBy: a.decidedBy,
    executedAt: a.executedAt,
    canApprove: a.status === "pending_approval",
    canRollback: a.status === "success" && a.reversible && !a.dryRun,
  };
}

async function loadAction(tx: Tx, orgId: string, id: string) {
  const [row] = await tx
    .select({ action: actions, resource: resourceRefColumns })
    .from(actions)
    .innerJoin(resources, eq(resources.id, actions.resourceId))
    .where(and(eq(actions.orgId, orgId), eq(actions.id, id)));
  return row;
}

/**
 * Move a pending action to approved/rejected. The conditional UPDATE makes
 * concurrent decisions safe: only one of them can match `pending_approval`.
 */
async function decide(
  tx: Tx,
  orgId: string,
  id: string,
  to: "approved" | "rejected",
  note: string | undefined,
  actor: Actor,
) {
  const [updated] = await tx
    .update(actions)
    .set({
      status: to,
      decidedAt: new Date(),
      decidedBy: actor.type === "user" ? actor.userId : null,
    })
    .where(
      and(eq(actions.orgId, orgId), eq(actions.id, id), eq(actions.status, "pending_approval")),
    )
    .returning({ id: actions.id });

  if (!updated) {
    const existing = await loadAction(tx, orgId, id);
    if (!existing) throw notFound("Action");
    throw conflict(`Action is ${existing.action.status}, not pending_approval`);
  }

  await tx.insert(actionEvents).values({
    orgId,
    actionId: id,
    fromStatus: "pending_approval",
    toStatus: to,
    actorType: actor.type,
    actorUserId: actor.type === "user" ? actor.userId : null,
    actorApiKeyId: actor.type === "api_key" ? actor.apiKeyId : null,
    note: note ?? null,
  });
  const row = await loadAction(tx, orgId, id);
  return toDto(row!.action, row!.resource);
}

export const actionsRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    "",
    {
      schema: {
        tags: ["actions"],
        operationId: "listActions",
        querystring: ListQuery.extend({ status: ActionStatus.optional() }),
        response: { 200: z.object({ data: z.array(ActionDto) }), ...errors },
      },
    },
    async (req) => {
      const { limit, offset, status } = req.query;
      const rows = await req.inOrg((tx) =>
        tx
          .select({ action: actions, resource: resourceRefColumns })
          .from(actions)
          .innerJoin(resources, eq(resources.id, actions.resourceId))
          .where(and(eq(actions.orgId, req.orgId), status ? eq(actions.status, status) : undefined))
          .orderBy(desc(actions.requestedAt))
          .limit(limit)
          .offset(offset),
      );
      return { data: rows.map((r) => toDto(r.action, r.resource)) };
    },
  );

  app.get(
    "/savings",
    {
      schema: {
        tags: ["actions"],
        operationId: "getSavings",
        response: {
          200: z.object({
            summary: z.object({
              totalHourly: z.number(),
              totalMonthly: z.number(),
              totalActions: z.number().int(),
              successful: z.number().int(),
              failed: z.number().int(),
              pending: z.number().int(),
              rolledBack: z.number().int(),
            }),
            byType: z.array(
              z.object({ actionType: ActionType, count: z.number().int(), savings: z.number() }),
            ),
          }),
          ...errors,
        },
      },
    },
    async (req) =>
      req.inOrg(async (tx) => {
        const status = (s: string) => num(sql`count(*) filter (where ${actions.status} = ${s})`);
        const succeeded = sql`${actions.status} = 'success'`;
        const [summary] = await tx
          .select({
            // Only executed actions save money; pending/failed ones are not counted.
            totalHourly: num(sql`sum(${actions.savingsHourly}) filter (where ${succeeded})`),
            totalMonthly: num(
              sql`sum(${actions.savingsMonthlyProjected}) filter (where ${succeeded})`,
            ),
            totalActions: count(),
            successful: status("success"),
            failed: status("failed"),
            pending: status("pending_approval"),
            rolledBack: status("rolled_back"),
          })
          .from(actions)
          .where(eq(actions.orgId, req.orgId));
        const savings = num(sql`sum(${actions.savingsMonthlyProjected})`);
        const byType = await tx
          .select({ actionType: actions.actionType, count: count(), savings })
          .from(actions)
          .where(and(eq(actions.orgId, req.orgId), eq(actions.status, "success")))
          .groupBy(actions.actionType)
          .orderBy(desc(savings));
        return { summary: summary!, byType };
      }),
  );

  app.get(
    "/:id",
    {
      schema: {
        tags: ["actions"],
        operationId: "getAction",
        params: IdParams,
        response: {
          200: ActionDto.extend({ events: z.array(ActionEventDto) }),
          ...errors,
        },
      },
    },
    async (req) =>
      req.inOrg(async (tx) => {
        const row = await loadAction(tx, req.orgId, req.params.id);
        if (!row) throw notFound("Action");
        const events = await tx
          .select({
            id: actionEvents.id,
            at: actionEvents.at,
            fromStatus: actionEvents.fromStatus,
            toStatus: actionEvents.toStatus,
            actorType: actionEvents.actorType,
            actorUserId: actionEvents.actorUserId,
            actorApiKeyId: actionEvents.actorApiKeyId,
            note: actionEvents.note,
          })
          .from(actionEvents)
          .where(and(eq(actionEvents.orgId, req.orgId), eq(actionEvents.actionId, req.params.id)))
          .orderBy(asc(actionEvents.at));
        return { ...toDto(row.action, row.resource), events };
      }),
  );

  const decisionSchema = (operationId: string, description: string) => ({
    tags: ["actions"],
    operationId,
    description,
    params: IdParams,
    body: DecisionBody,
    response: { 200: ActionDto, 409: ErrorResponse, ...errors },
  });

  app.post(
    "/:id/approve",
    {
      config: { permission: ["decide", "Action"] },
      schema: decisionSchema(
        "approveAction",
        "Approve a pending action and queue it for execution. Without a worker it stays approved until one picks it up.",
      ),
    },
    async (req) => {
      const dto = await req.inOrg((tx) =>
        decide(tx, req.orgId, req.params.id, "approved", req.body.note, req.actor),
      );
      // After commit, so the worker always sees the approved row.
      await app.jobs?.execute(req.orgId, dto.id);
      return dto;
    },
  );

  app.post(
    "/:id/reject",
    {
      config: { permission: ["decide", "Action"] },
      schema: decisionSchema("rejectAction", "Reject a pending action."),
    },
    async (req) =>
      req.inOrg((tx) => decide(tx, req.orgId, req.params.id, "rejected", req.body.note, req.actor)),
  );

  app.post(
    "/:id/rollback",
    {
      config: { permission: ["rollback", "Action"] },
      schema: {
        tags: ["actions"],
        operationId: "rollbackAction",
        description:
          "Queue the undo of a successful, reversible action. The worker moves it to executing, then rolled_back (or back to success with details.rollbackError).",
        params: IdParams,
        response: { 202: ActionDto, 409: ErrorResponse, 503: ErrorResponse, ...errors },
      },
    },
    async (req, reply) => {
      const row = await req.inOrg((tx) => loadAction(tx, req.orgId, req.params.id));
      if (!row) throw notFound("Action");
      const a = row.action;
      if (a.status !== "success")
        throw conflict(`Only successful actions can be rolled back (status: ${a.status})`);
      if (!a.reversible) throw conflict(`${a.actionType} cannot be undone`);
      if (a.dryRun) throw conflict("Dry-run actions changed nothing to roll back");
      await requireJobs(app.jobs).rollback(req.orgId, a.id, req.actor);
      return reply.code(202).send(toDto(a, row.resource));
    },
  );
};
