/**
 * The current organization: settings, members, invites and API keys.
 * Who may do what is declared per route (config.permission) and enforced
 * by plugins/auth.ts.
 */
import { apiKeys, invites, memberships, organizations, type Tx, users } from "@cloudsnip/db";
import { renderInviteEmail } from "@cloudsnip/notify";
import { MemberRole } from "@cloudsnip/shared";
import { and, asc, desc, eq, gt, isNull } from "drizzle-orm";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { generateApiKey, generateInviteToken } from "../auth/secrets";
import type { Config } from "../config";
import { conflict, HttpError, notFound } from "../lib/http-errors";
import { ErrorResponse, errors, IdParams, IsoDate } from "../schemas";

const Organization = z
  .object({
    id: z.uuid(),
    name: z.string(),
    slug: z.string(),
    createdAt: IsoDate,
    /** Your role here. */
    role: MemberRole,
  })
  .meta({ id: "Organization" });

const Member = z
  .object({
    userId: z.uuid(),
    email: z.string(),
    name: z.string().nullable(),
    role: MemberRole,
    joinedAt: IsoDate,
    lastSeenAt: IsoDate.nullable(),
  })
  .meta({ id: "Member" });

const InviteStatus = z.enum(["pending", "accepted", "revoked", "expired"]);
const Invite = z
  .object({
    id: z.uuid(),
    email: z.string(),
    role: MemberRole,
    status: InviteStatus,
    invitedBy: z.uuid().nullable(),
    createdAt: IsoDate,
    expiresAt: IsoDate,
    acceptedAt: IsoDate.nullable(),
  })
  .meta({ id: "Invite" });

const ApiKey = z
  .object({
    id: z.uuid(),
    name: z.string(),
    /** Public part of the key (csk_<prefix>_…), for recognising it in lists and logs. */
    prefix: z.string(),
    role: MemberRole,
    createdBy: z.uuid().nullable(),
    createdAt: IsoDate,
    expiresAt: IsoDate.nullable(),
    lastUsedAt: IsoDate.nullable(),
    revokedAt: IsoDate.nullable(),
  })
  .meta({ id: "ApiKey" });

const UserParams = z.object({ userId: z.uuid() });
const date = (v: Date | string) => new Date(v);
const maybeDate = (v: Date | string | null) => (v ? new Date(v) : null);

/** Best effort: the invite exists either way, and the response carries the link. */
async function sendInviteEmail(
  app: FastifyInstance,
  req: FastifyRequest,
  invite: typeof invites.$inferSelect,
  acceptUrl: string,
): Promise<boolean> {
  const sender = app.notify.email;
  if (!sender || req.principal.kind !== "user") return false;
  try {
    const [org] = await req.inOrg((tx) =>
      tx
        .select({ name: organizations.name })
        .from(organizations)
        .where(eq(organizations.id, invite.orgId)),
    );
    await sender.send(
      renderInviteEmail(invite.email, {
        orgName: org?.name ?? "CloudSnip",
        inviterName: req.principal.name ?? req.principal.email,
        role: invite.role,
        acceptUrl,
        expiresAt: invite.expiresAt,
      }),
    );
    // A log-only sender (development) didn't deliver anything.
    return sender.mode === "resend";
  } catch (err) {
    req.log.warn({ err: String(err), inviteId: invite.id }, "invite email failed");
    return false;
  }
}

function inviteDto(row: typeof invites.$inferSelect, now = new Date()): z.infer<typeof Invite> {
  const status = row.acceptedAt
    ? "accepted"
    : row.revokedAt
      ? "revoked"
      : date(row.expiresAt) <= now
        ? "expired"
        : "pending";
  return {
    id: row.id,
    email: row.email,
    role: row.role,
    status,
    invitedBy: row.invitedBy,
    createdAt: date(row.createdAt),
    expiresAt: date(row.expiresAt),
    acceptedAt: maybeDate(row.acceptedAt),
  };
}

function apiKeyDto(row: typeof apiKeys.$inferSelect): z.infer<typeof ApiKey> {
  return {
    id: row.id,
    name: row.name,
    prefix: `csk_${row.prefix}`,
    role: row.role,
    createdBy: row.createdBy,
    createdAt: date(row.createdAt),
    expiresAt: maybeDate(row.expiresAt),
    lastUsedAt: maybeDate(row.lastUsedAt),
    revokedAt: maybeDate(row.revokedAt),
  };
}

/**
 * Lock the organization's admin memberships and fail if `userId` is the
 * last one. The row lock serialises concurrent demotions/removals, so two
 * admins can't remove each other at once and leave nobody in charge.
 */
async function assertNotLastAdmin(tx: Tx, orgId: string, userId: string) {
  const admins = await tx
    .select({ userId: memberships.userId })
    .from(memberships)
    .where(and(eq(memberships.orgId, orgId), eq(memberships.role, "admin")))
    .for("update");
  if (admins.length === 1 && admins[0]!.userId === userId) {
    throw conflict("An organization needs at least one admin; promote someone else first");
  }
}

export const orgRoutes: FastifyPluginAsyncZod<{ config: Config }> = async (app, opts) => {
  const withConflict = { 409: ErrorResponse, ...errors };

  // ─── organization ───────────────────────────────────────────────────────────

  app.get(
    "",
    {
      schema: {
        tags: ["organization"],
        operationId: "getOrganization",
        response: { 200: Organization, ...errors },
      },
    },
    async (req) => {
      const [org] = await req.inOrg((tx) =>
        tx.select().from(organizations).where(eq(organizations.id, req.orgId)),
      );
      return { ...org!, createdAt: date(org!.createdAt), role: req.role };
    },
  );

  app.patch(
    "",
    {
      config: { permission: ["update", "Organization"] },
      schema: {
        tags: ["organization"],
        operationId: "updateOrganization",
        body: z.object({ name: z.string().trim().min(1).max(200) }),
        response: { 200: Organization, ...errors },
      },
    },
    async (req) => {
      const [org] = await req.inOrg((tx) =>
        tx
          .update(organizations)
          .set({ name: req.body.name })
          .where(eq(organizations.id, req.orgId))
          .returning(),
      );
      return { ...org!, createdAt: date(org!.createdAt), role: req.role };
    },
  );

  // ─── members ────────────────────────────────────────────────────────────────

  app.get(
    "/members",
    {
      schema: {
        tags: ["organization"],
        operationId: "listMembers",
        response: { 200: z.object({ data: z.array(Member) }), ...errors },
      },
    },
    async (req) => {
      const rows = await req.inOrg((tx) =>
        tx
          .select({
            userId: users.id,
            email: users.email,
            name: users.name,
            role: memberships.role,
            joinedAt: memberships.createdAt,
            lastSeenAt: users.lastSeenAt,
          })
          .from(memberships)
          .innerJoin(users, eq(users.id, memberships.userId))
          .where(eq(memberships.orgId, req.orgId))
          .orderBy(asc(users.email)),
      );
      return {
        data: rows.map((r) => ({
          ...r,
          joinedAt: date(r.joinedAt),
          lastSeenAt: maybeDate(r.lastSeenAt),
        })),
      };
    },
  );

  app.patch(
    "/members/:userId",
    {
      config: { permission: ["update", "Member"] },
      schema: {
        tags: ["organization"],
        operationId: "updateMemberRole",
        params: UserParams,
        body: z.object({ role: MemberRole }),
        response: { 200: Member, ...withConflict },
      },
    },
    async (req) =>
      req.inOrg(async (tx) => {
        if (req.body.role !== "admin") {
          await assertNotLastAdmin(tx, req.orgId, req.params.userId);
        }
        const [m] = await tx
          .update(memberships)
          .set({ role: req.body.role })
          .where(and(eq(memberships.orgId, req.orgId), eq(memberships.userId, req.params.userId)))
          .returning();
        if (!m) throw notFound("Member");
        const [u] = await tx.select().from(users).where(eq(users.id, m.userId));
        return {
          userId: m.userId,
          email: u!.email,
          name: u!.name,
          role: m.role,
          joinedAt: date(m.createdAt),
          lastSeenAt: maybeDate(u!.lastSeenAt),
        };
      }),
  );

  app.delete(
    "/members/:userId",
    {
      config: { permission: ["delete", "Member"] },
      schema: {
        tags: ["organization"],
        operationId: "removeMember",
        params: UserParams,
        response: { 204: z.null(), ...withConflict },
      },
    },
    async (req, reply) => {
      await req.inOrg(async (tx) => {
        await assertNotLastAdmin(tx, req.orgId, req.params.userId);
        const removed = await tx
          .delete(memberships)
          .where(and(eq(memberships.orgId, req.orgId), eq(memberships.userId, req.params.userId)))
          .returning({ userId: memberships.userId });
        if (removed.length === 0) throw notFound("Member");
      });
      return reply.code(204).send(null);
    },
  );

  app.post(
    "/leave",
    {
      // Anyone may leave; the handler rejects API keys and the last admin.
      config: { permission: ["read", "Organization"] },
      schema: {
        tags: ["organization"],
        operationId: "leaveOrganization",
        description: "Leave this organization. The last admin can't leave.",
        response: { 204: z.null(), ...withConflict },
      },
    },
    async (req, reply) => {
      if (req.principal.kind !== "user") {
        throw new HttpError(403, "API keys can't leave an organization; revoke the key instead");
      }
      const userId = req.principal.userId;
      await req.inOrg(async (tx) => {
        await assertNotLastAdmin(tx, req.orgId, userId);
        await tx
          .delete(memberships)
          .where(and(eq(memberships.orgId, req.orgId), eq(memberships.userId, userId)));
      });
      return reply.code(204).send(null);
    },
  );

  // ─── invites ────────────────────────────────────────────────────────────────

  app.get(
    "/invites",
    {
      config: { permission: ["read", "Invite"] },
      schema: {
        tags: ["organization"],
        operationId: "listInvites",
        response: { 200: z.object({ data: z.array(Invite) }), ...errors },
      },
    },
    async (req) => {
      const rows = await req.inOrg((tx) =>
        tx
          .select()
          .from(invites)
          .where(eq(invites.orgId, req.orgId))
          .orderBy(desc(invites.createdAt))
          .limit(200),
      );
      return { data: rows.map((r) => inviteDto(r)) };
    },
  );

  app.post(
    "/invites",
    {
      config: { permission: ["create", "Invite"] },
      schema: {
        tags: ["organization"],
        operationId: "createInvite",
        description:
          "Invite someone by email. The invite link is emailed when the server has an email provider (`emailSent`), and the token is also returned once so it can be shared another way. Inviting the same email again replaces the earlier pending invite.",
        body: z.object({ email: z.email().max(320), role: MemberRole.default("viewer") }),
        response: {
          201: z.object({
            invite: Invite,
            token: z.string(),
            acceptUrl: z.string(),
            /** False when no email provider is configured or sending failed: share acceptUrl yourself. */
            emailSent: z.boolean(),
          }),
          ...withConflict,
        },
      },
    },
    async (req, reply) => {
      if (req.principal.kind !== "user") throw new Error("unreachable: API keys can't invite");
      const invitedBy = req.principal.userId;
      const email = req.body.email.trim().toLowerCase();
      const { token, tokenHash } = generateInviteToken();
      const invite = await req.inOrg(async (tx) => {
        const [member] = await tx
          .select({ userId: memberships.userId })
          .from(memberships)
          .innerJoin(users, eq(users.id, memberships.userId))
          .where(and(eq(memberships.orgId, req.orgId), eq(users.email, email)));
        if (member) throw conflict(`${email} is already a member`);
        const now = new Date();
        await tx
          .update(invites)
          .set({ revokedAt: now })
          .where(
            and(
              eq(invites.orgId, req.orgId),
              eq(invites.email, email),
              isNull(invites.acceptedAt),
              isNull(invites.revokedAt),
              gt(invites.expiresAt, now),
            ),
          );
        const [row] = await tx
          .insert(invites)
          .values({
            orgId: req.orgId,
            email,
            role: req.body.role,
            tokenHash,
            invitedBy,
            expiresAt: new Date(now.getTime() + opts.config.INVITE_TTL_HOURS * 3_600_000),
          })
          .returning();
        return row!;
      });
      // Fragment, not query string: the token never reaches server logs or Referer headers.
      const acceptUrl = `${opts.config.WEB_APP_URL.replace(/\/$/, "")}/invite#token=${token}`;
      const emailSent = await sendInviteEmail(app, req, invite, acceptUrl);
      return reply.code(201).send({ invite: inviteDto(invite), token, acceptUrl, emailSent });
    },
  );

  app.delete(
    "/invites/:id",
    {
      config: { permission: ["delete", "Invite"] },
      schema: {
        tags: ["organization"],
        operationId: "revokeInvite",
        params: IdParams,
        response: { 204: z.null(), ...errors },
      },
    },
    async (req, reply) => {
      const revoked = await req.inOrg((tx) =>
        tx
          .update(invites)
          .set({ revokedAt: new Date() })
          .where(
            and(
              eq(invites.orgId, req.orgId),
              eq(invites.id, req.params.id),
              isNull(invites.acceptedAt),
              isNull(invites.revokedAt),
            ),
          )
          .returning({ id: invites.id }),
      );
      if (revoked.length === 0) throw notFound("Pending invite");
      return reply.code(204).send(null);
    },
  );

  // ─── API keys ───────────────────────────────────────────────────────────────

  app.get(
    "/api-keys",
    {
      config: { permission: ["read", "ApiKey"] },
      schema: {
        tags: ["organization"],
        operationId: "listApiKeys",
        response: { 200: z.object({ data: z.array(ApiKey) }), ...errors },
      },
    },
    async (req) => {
      const rows = await req.inOrg((tx) =>
        tx
          .select()
          .from(apiKeys)
          .where(eq(apiKeys.orgId, req.orgId))
          .orderBy(desc(apiKeys.createdAt)),
      );
      return { data: rows.map(apiKeyDto) };
    },
  );

  app.post(
    "/api-keys",
    {
      config: { permission: ["create", "ApiKey"] },
      schema: {
        tags: ["organization"],
        operationId: "createApiKey",
        description:
          "Create an API key for scripts and integrations. The key is returned once; store it securely. Keys act with their role but can never manage members, invites, keys or organization settings.",
        body: z.object({
          name: z.string().trim().min(1).max(100),
          role: MemberRole.default("viewer"),
          expiresInDays: z.number().int().min(1).max(730).optional(),
        }),
        response: { 201: z.object({ apiKey: ApiKey, key: z.string() }), ...errors },
      },
    },
    async (req, reply) => {
      const { key, prefix, secretHash } = generateApiKey();
      const createdBy = req.principal.kind === "user" ? req.principal.userId : null;
      const { expiresInDays } = req.body;
      const [row] = await req.inOrg((tx) =>
        tx
          .insert(apiKeys)
          .values({
            orgId: req.orgId,
            name: req.body.name,
            role: req.body.role,
            prefix,
            secretHash,
            createdBy,
            expiresAt: expiresInDays ? new Date(Date.now() + expiresInDays * 86_400_000) : null,
          })
          .returning(),
      );
      return reply.code(201).send({ apiKey: apiKeyDto(row!), key });
    },
  );

  app.delete(
    "/api-keys/:id",
    {
      config: { permission: ["delete", "ApiKey"] },
      schema: {
        tags: ["organization"],
        operationId: "revokeApiKey",
        params: IdParams,
        response: { 204: z.null(), ...errors },
      },
    },
    async (req, reply) => {
      const revoked = await req.inOrg((tx) =>
        tx
          .update(apiKeys)
          .set({ revokedAt: new Date() })
          .where(
            and(
              eq(apiKeys.orgId, req.orgId),
              eq(apiKeys.id, req.params.id),
              isNull(apiKeys.revokedAt),
            ),
          )
          .returning({ id: apiKeys.id }),
      );
      if (revoked.length === 0) throw notFound("Active API key");
      return reply.code(204).send(null);
    },
  );
};
