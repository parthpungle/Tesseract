import { resources } from "@cloudsnip/db";
import { ResourceType } from "@cloudsnip/shared";
import { and, asc, count, desc, eq } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { notFound } from "../lib/http-errors";
import { ResourceDto, toResourceDto } from "../lib/resources";
import { errors, IdParams, ListQuery } from "../schemas";

export const resourcesRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    "",
    {
      schema: {
        tags: ["resources"],
        operationId: "listResources",
        querystring: ListQuery.extend({ resourceType: ResourceType.optional() }),
        response: { 200: z.object({ data: z.array(ResourceDto), total: z.number().int() }) },
      },
    },
    async (req) => {
      const { limit, offset, resourceType } = req.query;
      const where = and(
        eq(resources.orgId, req.orgId),
        resourceType ? eq(resources.resourceType, resourceType) : undefined,
      );
      return req.inOrg(async (tx) => {
        const rows = await tx
          .select()
          .from(resources)
          .where(where)
          .orderBy(desc(resources.lastSeen), asc(resources.name))
          .limit(limit)
          .offset(offset);
        const [total] = await tx.select({ n: count() }).from(resources).where(where);
        return { data: rows.map(toResourceDto), total: total?.n ?? 0 };
      });
    },
  );

  app.get(
    "/:id",
    {
      schema: {
        tags: ["resources"],
        operationId: "getResource",
        params: IdParams,
        response: { 200: ResourceDto, ...errors },
      },
    },
    async (req) => {
      const [row] = await req.inOrg((tx) =>
        tx
          .select()
          .from(resources)
          .where(and(eq(resources.orgId, req.orgId), eq(resources.id, req.params.id))),
      );
      if (!row) throw notFound("Resource");
      return toResourceDto(row);
    },
  );
};
