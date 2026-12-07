/**
 * Approve or reject a pending action, from the web app, an API key, or a
 * Slack/Teams button. All paths share the same conditional update, audit
 * record and follow-up jobs.
 */
import { actionEvents, actions, type Database, memberships, type Tx, users } from "@tesseract/db";
import type { PipelineClient } from "@tesseract/pipeline";
import { defineAbilityFor, type MemberRole } from "@tesseract/shared";
import { and, eq, sql } from "drizzle-orm";
import type { Actor } from "../auth/authenticator";
import { conflict, notFound } from "./http-errors";

/** Web/API callers, or a member identified through Slack or Teams. */
export type DecisionActor = Actor | { type: "slack" | "teams"; userId: string };

/**
 * pending_approval → approved | rejected. The conditional UPDATE makes
 * concurrent decisions safe: only one of them can match `pending_approval`.
 * Throws 404 for an unknown action and 409 if it was already decided.
 */
export async function decideAction(
  tx: Tx,
  orgId: string,
  id: string,
  to: "approved" | "rejected",
  note: string | null | undefined,
  actor: DecisionActor,
) {
  const userId = actor.type === "api_key" ? null : actor.userId;
  const [updated] = await tx
    .update(actions)
    .set({ status: to, decidedAt: new Date(), decidedBy: userId })
    .where(
      and(eq(actions.orgId, orgId), eq(actions.id, id), eq(actions.status, "pending_approval")),
    )
    .returning({ id: actions.id });

  if (!updated) {
    const [existing] = await tx
      .select({ status: actions.status })
      .from(actions)
      .where(and(eq(actions.orgId, orgId), eq(actions.id, id)));
    if (!existing) throw notFound("Action");
    throw conflict(`Action is ${existing.status}, not pending_approval`, {
      status: existing.status,
    });
  }

  await tx.insert(actionEvents).values({
    orgId,
    actionId: id,
    fromStatus: "pending_approval",
    toStatus: to,
    actorType: actor.type,
    actorUserId: userId,
    actorApiKeyId: actor.type === "api_key" ? actor.apiKeyId : null,
    note: note ?? null,
  });
}

/** After the decision commits: run it if approved, and refresh Slack/Teams/email. */
export async function afterDecision(
  jobs: PipelineClient | null,
  orgId: string,
  actionId: string,
  to: "approved" | "rejected",
) {
  if (!jobs) return;
  if (to === "approved") await jobs.execute(orgId, actionId);
  await jobs.notify(orgId, { kind: "action", actionId });
}

/**
 * The Tesseract member behind a Slack or Teams identity, matched by email,
 * and whether their role lets them decide actions.
 */
export async function memberByEmail(db: Database, orgId: string, email: string) {
  const [m] = await db
    .select({ userId: users.id, name: users.name, role: memberships.role })
    .from(users)
    .innerJoin(memberships, eq(memberships.userId, users.id))
    .where(and(eq(memberships.orgId, orgId), sql`lower(${users.email}) = ${email.toLowerCase()}`));
  return m ? { ...m, canDecide: canDecide(m.role) } : null;
}

const canDecide = (role: MemberRole) => defineAbilityFor(role).can("decide", "Action");
