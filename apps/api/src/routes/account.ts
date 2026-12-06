/**
 * Account-level endpoints: who am I, create an organization, accept an
 * invite. Signed-in users only; not scoped to an organization.
 */
import { randomBytes } from "node:crypto";
import { type Database, invites, memberships, organizations } from "@cloudsnip/db";
import { MemberRole } from "@cloudsnip/shared";
import { asc, eq } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import type { Principal } from "../auth/authenticator";
import { sha256 } from "../auth/secrets";
import { conflict, HttpError, notFound } from "../lib/http-errors";
import { ErrorResponse, errors, IsoDate } from "../schemas";

const Slug = z
  .string()
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "lowercase letters, digits and single hyphens")
  .min(2)
  .max(64);

export const OrgSummary = z
  .object({ id: z.uuid(), name: z.string(), slug: z.string(), role: MemberRole })
  .meta({ id: "OrgSummary" });

const Me = z
  .object({
    user: z.object({ id: z.uuid(), email: z.string(), name: z.string().nullable() }),
    organizations: z.array(OrgSummary),
  })
  .meta({ id: "Me" });

const user = (p: Principal) => p as Extract<Principal, { kind: "user" }>;

export function slugify(name: string): string {
  const base = name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/, "");
  return base.length >= 2 ? base : "org";
}

export const accountRoutes: FastifyPluginAsyncZod<{ db: Database }> = async (app, { db }) => {
  const account = { org: false } as const;

  app.get(
    "/me",
    {
      config: account,
      schema: {
        tags: ["account"],
        operationId: "getMe",
        description:
          "The signed-in user and the organizations they belong to, with their role in each.",
        response: { 200: Me, 401: ErrorResponse, 403: ErrorResponse },
      },
    },
    async (req) => {
      const me = user(req.principal);
      const orgs = await db
        .select({
          id: organizations.id,
          name: organizations.name,
          slug: organizations.slug,
          role: memberships.role,
        })
        .from(memberships)
        .innerJoin(organizations, eq(organizations.id, memberships.orgId))
        .where(eq(memberships.userId, me.userId))
        .orderBy(asc(organizations.name));
      return { user: { id: me.userId, email: me.email, name: me.name }, organizations: orgs };
    },
  );

  app.post(
    "/orgs",
    {
      config: account,
      schema: {
        tags: ["account"],
        operationId: "createOrganization",
        description: "Create an organization. You become its admin.",
        body: z.object({
          name: z.string().trim().min(1).max(200),
          slug: Slug.optional(),
        }),
        response: { 201: OrgSummary, 409: ErrorResponse, ...errors },
      },
    },
    async (req, reply) => {
      const me = user(req.principal);
      const base = req.body.slug ?? slugify(req.body.name);
      const org = await db.transaction(async (tx) => {
        // A chosen slug must be free; a generated one gets a suffix until it is.
        for (let attempt = 0; attempt < 5; attempt++) {
          const slug = attempt === 0 ? base : `${base}-${randomBytes(3).toString("hex")}`;
          const [created] = await tx
            .insert(organizations)
            .values({ name: req.body.name, slug })
            .onConflictDoNothing({ target: organizations.slug })
            .returning();
          if (created) {
            await tx
              .insert(memberships)
              .values({ orgId: created.id, userId: me.userId, role: "admin" });
            return created;
          }
          if (req.body.slug) throw conflict(`The slug ${slug} is taken`);
        }
        throw conflict("Couldn't find a free slug; pass one explicitly");
      });
      return reply
        .code(201)
        .send({ id: org.id, name: org.name, slug: org.slug, role: "admin" as const });
    },
  );

  app.post(
    "/invites/accept",
    {
      config: account,
      schema: {
        tags: ["account"],
        operationId: "acceptInvite",
        description:
          "Join an organization with an invite token. The invite's email must match your verified sign-in email.",
        body: z.object({ token: z.string().min(20).max(200) }),
        response: {
          200: OrgSummary.extend({ joinedAt: IsoDate }),
          409: ErrorResponse,
          ...errors,
        },
      },
    },
    async (req) => {
      const me = user(req.principal);
      return db.transaction(async (tx) => {
        const [invite] = await tx
          .select()
          .from(invites)
          .where(eq(invites.tokenHash, sha256(req.body.token)))
          .for("update");
        if (!invite || invite.revokedAt) throw notFound("Invite");
        if (invite.acceptedAt) throw conflict("This invite has already been used");
        if (new Date(invite.expiresAt) <= new Date()) throw conflict("This invite has expired");
        if (invite.email !== me.email.toLowerCase()) {
          throw new HttpError(403, "This invite was sent to a different email address");
        }
        if (!me.emailVerified) {
          throw new HttpError(403, "Verify your email address with your identity provider first");
        }

        const [joined] = await tx
          .insert(memberships)
          .values({ orgId: invite.orgId, userId: me.userId, role: invite.role })
          .onConflictDoNothing()
          .returning();
        if (!joined) throw conflict("You are already a member of this organization");
        await tx
          .update(invites)
          .set({ acceptedAt: new Date(), acceptedBy: me.userId })
          .where(eq(invites.id, invite.id));

        const [org] = await tx
          .select()
          .from(organizations)
          .where(eq(organizations.id, invite.orgId));
        return {
          id: org!.id,
          name: org!.name,
          slug: org!.slug,
          role: joined.role,
          joinedAt: new Date(joined.createdAt),
        };
      });
    },
  );
};
