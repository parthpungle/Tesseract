import { budgets } from "@tesseract/db";
import { BudgetInput, ResourceType } from "@tesseract/shared";
import { and, desc, eq } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { notFound } from "../lib/http-errors";
import { errors, IdParams, IsoDate, round } from "../schemas";

const BudgetDto = z
  .object({
    id: z.uuid(),
    name: z.string(),
    resourceType: ResourceType.nullable().describe("null = all resource types"),
    monthlyLimit: z.number(),
    currentSpend: z.number(),
    percentUsed: z.number(),
    alertThresholds: z.array(z.number().int()),
    alertsSent: z.array(z.number().int()),
    lastChecked: IsoDate.nullable(),
    createdAt: IsoDate,
  })
  .meta({ id: "Budget" });

type Row = typeof budgets.$inferSelect;
const toDto = (b: Row): z.output<typeof BudgetDto> => ({
  id: b.id,
  name: b.name,
  resourceType: b.resourceType,
  monthlyLimit: b.monthlyLimit,
  currentSpend: b.currentSpend,
  percentUsed: b.monthlyLimit > 0 ? round((b.currentSpend / b.monthlyLimit) * 100, 1) : 0,
  alertThresholds: b.alertThresholds,
  alertsSent: b.alertsSent,
  lastChecked: b.lastChecked,
  createdAt: b.createdAt,
});

export const budgetsRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    "",
    {
      schema: {
        tags: ["budgets"],
        operationId: "listBudgets",
        response: { 200: z.object({ data: z.array(BudgetDto) }), ...errors },
      },
    },
    async (req) => {
      const rows = await req.inOrg((tx) =>
        tx
          .select()
          .from(budgets)
          .where(eq(budgets.orgId, req.orgId))
          .orderBy(desc(budgets.createdAt)),
      );
      return { data: rows.map(toDto) };
    },
  );

  app.post(
    "",
    {
      config: { permission: ["create", "Budget"] },
      schema: {
        tags: ["budgets"],
        operationId: "createBudget",
        body: BudgetInput,
        response: { 201: BudgetDto, ...errors },
      },
    },
    async (req, reply) => {
      const [row] = await req.inOrg((tx) =>
        tx
          .insert(budgets)
          .values({
            orgId: req.orgId,
            ...req.body,
            alertThresholds: [...req.body.alertThresholds].sort((a, b) => a - b),
          })
          .returning(),
      );
      return reply.code(201).send(toDto(row!));
    },
  );

  app.delete(
    "/:id",
    {
      config: { permission: ["delete", "Budget"] },
      schema: {
        tags: ["budgets"],
        operationId: "deleteBudget",
        params: IdParams,
        response: { 204: z.null(), ...errors },
      },
    },
    async (req, reply) => {
      const deleted = await req.inOrg((tx) =>
        tx
          .delete(budgets)
          .where(and(eq(budgets.orgId, req.orgId), eq(budgets.id, req.params.id)))
          .returning({ id: budgets.id }),
      );
      if (deleted.length === 0) throw notFound("Budget");
      return reply.code(204).send(null);
    },
  );
};
