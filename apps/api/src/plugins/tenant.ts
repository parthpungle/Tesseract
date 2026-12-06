import { type Database, organizations, type Tx, withOrg } from "@cloudsnip/db";
import { eq } from "drizzle-orm";
import type { FastifyInstance, FastifyRequest } from "fastify";
import fp from "fastify-plugin";
import { z } from "zod";
import type { Config } from "../config";
import { HttpError } from "../lib/http-errors";

declare module "fastify" {
  interface FastifyRequest {
    orgId: string;
    /** Run queries in a transaction scoped to the request's organization (RLS). */
    inOrg<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
  }
}

export const ORG_HEADER = "x-org-id";
const OrgId = z.uuid();

/**
 * Resolves the organization for every request under /api.
 * Phase 2 trusts the `x-org-id` header (dev only); phase 4 swaps this for
 * a verified JWT + membership lookup without changing route code.
 */
export const tenantPlugin = fp(
  async (app: FastifyInstance, opts: { db: Database; config: Config }) => {
    const known = new Set<string>();

    app.decorateRequest("orgId", "");
    app.decorateRequest("inOrg", function <T>(this: FastifyRequest, fn: (tx: Tx) => Promise<T>) {
      return withOrg(opts.db, this.orgId, fn);
    });

    app.addHook("onRequest", async (req) => {
      const path = req.url.split("?")[0] ?? "";
      if (!path.startsWith("/api/")) return;

      const raw = req.headers[ORG_HEADER];
      const parsed = OrgId.safeParse(Array.isArray(raw) ? raw[0] : raw);
      if (!parsed.success) {
        throw new HttpError(401, `Missing or invalid ${ORG_HEADER} header`);
      }
      if (!known.has(parsed.data)) {
        const [org] = await opts.db
          .select({ id: organizations.id })
          .from(organizations)
          .where(eq(organizations.id, parsed.data));
        if (!org) throw new HttpError(403, "Unknown organization");
        known.add(parsed.data);
      }
      req.orgId = parsed.data;
    });
  },
  { name: "tenant" },
);
