import { simulationEvents } from "@tesseract/db";
import { SIMULATION_SCENARIO_IDS, SIMULATION_SCENARIOS } from "@tesseract/pipeline";
import { desc, eq } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { requireJobs } from "../lib/http-errors";
import { ErrorResponse, errors, IsoDate, ListQuery } from "../schemas";

const Scenario = z.enum(SIMULATION_SCENARIO_IDS);

const SimulationEventDto = z
  .object({
    id: z.uuid(),
    scenario: z.string(),
    resourceExternalId: z.string(),
    resourceName: z.string().nullable(),
    injectedPoints: z.number().int(),
    cloudActionTaken: z.boolean(),
    description: z.string(),
    triggeredBy: z.enum(["auto", "manual"]),
    triggeredAt: IsoDate,
  })
  .meta({ id: "SimulationEvent" });

export const simulationRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    "/scenarios",
    {
      schema: {
        tags: ["simulation"],
        operationId: "listScenarios",
        response: {
          200: z.object({
            scenarios: z.array(z.object({ id: Scenario, description: z.string() })),
          }),
          ...errors,
        },
      },
    },
    async () => ({
      scenarios: SIMULATION_SCENARIO_IDS.map((id) => ({
        id,
        description: SIMULATION_SCENARIOS[id],
      })),
    }),
  );

  app.get(
    "/history",
    {
      schema: {
        tags: ["simulation"],
        operationId: "listSimulationHistory",
        querystring: ListQuery,
        response: { 200: z.object({ data: z.array(SimulationEventDto) }), ...errors },
      },
    },
    async (req) => {
      const rows = await req.inOrg((tx) =>
        tx
          .select()
          .from(simulationEvents)
          .where(eq(simulationEvents.orgId, req.orgId))
          .orderBy(desc(simulationEvents.triggeredAt))
          .limit(req.query.limit)
          .offset(req.query.offset),
      );
      return { data: rows.map(({ orgId: _o, ...e }) => e) };
    },
  );

  const queued = {
    202: z.object({ message: z.string() }),
    503: ErrorResponse,
    ...errors,
  };

  app.post(
    "/trigger",
    {
      config: { permission: ["trigger", "Simulation"] },
      schema: {
        tags: ["simulation"],
        operationId: "triggerScenario",
        description:
          "Queue a scenario: synthetic metrics are injected for a matching resource and detection runs. The outcome appears in /simulation/history.",
        body: z.object({ scenario: Scenario }),
        response: queued,
      },
    },
    async (req, reply) => {
      await requireJobs(app.jobs).simulate(req.orgId, req.body.scenario);
      return reply.code(202).send({ message: `Simulation ${req.body.scenario} queued` });
    },
  );

  app.post(
    "/auto",
    {
      config: { permission: ["trigger", "Simulation"] },
      schema: {
        tags: ["simulation"],
        operationId: "runAutoSimulation",
        description: "Queue one scenario picked at random among those the fleet supports.",
        response: queued,
      },
    },
    async (req, reply) => {
      await requireJobs(app.jobs).simulate(req.orgId, null);
      return reply.code(202).send({ message: "Random simulation queued" });
    },
  );
};
