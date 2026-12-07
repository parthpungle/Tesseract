/**
 * Authentication, tenancy and authorization for every /api route.
 *
 * 1. Authenticate `Authorization: Bearer <JWT | API key>` → req.principal.
 * 2. Resolve the organization (x-org-id header, or the user's only one)
 *    and the caller's role in it → req.orgId, req.role, req.ability.
 * 3. Check the route's `config.permission` with CASL.
 *
 * Route config:
 *   permission: [action, subject]  required on every mutating /api route
 *                                  (startup fails otherwise); GETs default to read.
 *   org: false                     account-level route (/api/me, /api/orgs, invite
 *                                  acceptance): signed-in user, no organization.
 */
import { type Database, type Tx, withOrg } from "@tesseract/db";
import {
  type AppAbility,
  defineAbilityFor,
  type MemberRole,
  minimumRole,
  type Permission,
} from "@tesseract/shared";
import type { FastifyInstance, FastifyRequest } from "fastify";
import fp from "fastify-plugin";
import { z } from "zod";
import { type Actor, type Authenticator, actorOf, type Principal } from "../auth/authenticator";
import { HttpError } from "../lib/http-errors";

declare module "fastify" {
  interface FastifyContextConfig {
    permission?: Permission;
    org?: boolean;
  }
  interface FastifyRequest {
    principal: Principal;
    orgId: string;
    role: MemberRole;
    ability: AppAbility;
    /** The signed-in user or API key, for audit records. */
    actor: Actor;
    /** Run queries in a transaction scoped to the request's organization (RLS). */
    inOrg<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
  }
}

export const ORG_HEADER = "x-org-id";
const OrgId = z.uuid();

const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export function parseOrgHeader(raw: unknown): string | undefined {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (value === undefined || value === "") return undefined;
  const parsed = OrgId.safeParse(value);
  if (!parsed.success) throw new HttpError(400, `Invalid ${ORG_HEADER} header`);
  return parsed.data;
}

export const authPlugin = fp(
  async (app: FastifyInstance, opts: { db: Database; authenticator: Authenticator }) => {
    app.decorateRequest("principal", null as never);
    app.decorateRequest("orgId", "");
    app.decorateRequest("role", "viewer");
    app.decorateRequest("ability", null as never);
    app.decorateRequest("actor", null as never);
    app.decorateRequest("inOrg", function <T>(this: FastifyRequest, fn: (tx: Tx) => Promise<T>) {
      if (!this.orgId) throw new Error("inOrg() called on a route without an organization");
      return withOrg(opts.db, this.orgId, fn);
    });

    // Every mutating /api route must say who may call it, and the docs say so too.
    app.addHook("onRoute", (route) => {
      if (!route.url.startsWith("/api/")) return;
      const config = (route.config ?? {}) as { permission?: Permission; org?: boolean };
      const methods = [route.method].flat();
      if (methods.some((m) => MUTATING.has(m)) && !config.permission && config.org !== false) {
        throw new Error(`${methods.join(",")} ${route.url} needs config.permission`);
      }
      if (route.schema) {
        const notes: string[] = [];
        if (config.permission) {
          notes.push(`Requires the \`${minimumRole(config.permission)}\` role.`);
        }
        if (config.org === false) {
          notes.push("Signed-in users only (no API keys); not scoped to an organization.");
          route.schema = { ...route.schema, security: [{ bearerAuth: [] }] };
        }
        if (notes.length) {
          const description = (route.schema as { description?: string }).description;
          route.schema = {
            ...route.schema,
            description: [description, ...notes].filter(Boolean).join("\n\n"),
          };
        }
      }
    });

    app.addHook("onRequest", async (req) => {
      const path = req.url.split("?")[0] ?? "";
      // CORS preflights carry no credentials; @fastify/cors answers them.
      if (!path.startsWith("/api/") || req.method === "OPTIONS") return;
      const config = req.routeOptions.config ?? {};

      const principal = await opts.authenticator.fromHeader(req.headers.authorization);
      req.principal = principal;
      req.actor = actorOf(principal);

      if (config.org === false) {
        if (principal.kind !== "user") {
          throw new HttpError(403, "API keys can't use account-level endpoints");
        }
        return;
      }

      const { orgId, role } = await opts.authenticator.resolveOrg(
        principal,
        parseOrgHeader(req.headers[ORG_HEADER]),
      );
      req.orgId = orgId;
      req.role = role;
      req.ability = defineAbilityFor(role, principal.kind);

      const permission = config.permission;
      if (permission && !req.ability.can(...permission)) {
        throw new HttpError(
          403,
          principal.kind === "api_key" && defineAbilityFor(role).can(...permission)
            ? "API keys can't change members, invites, API keys, integrations or organization settings"
            : `This needs the ${minimumRole(permission)} role (you are ${role})`,
        );
      }
    });
  },
  { name: "auth" },
);
