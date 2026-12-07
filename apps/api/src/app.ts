import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import type { Database } from "@tesseract/db";
import { createNotifyServices, type NotifyServices } from "@tesseract/notify";
import { MlClient, type PipelineClient } from "@tesseract/pipeline";
import { captureException } from "@tesseract/telemetry";
import Fastify, { type FastifyServerOptions } from "fastify";
import {
  hasZodFastifySchemaValidationErrors,
  isResponseSerializationError,
  jsonSchemaTransform,
  jsonSchemaTransformObject,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from "fastify-type-provider-zod";
import { Authenticator } from "./auth/authenticator";
import { createTokenVerifier, type TokenVerifier } from "./auth/tokens";
import type { Config } from "./config";
import { HttpError } from "./lib/http-errors";
import { authPlugin, ORG_HEADER } from "./plugins/auth";
import { accountRoutes } from "./routes/account";
import { actionsRoutes } from "./routes/actions";
import { analyticsRoutes } from "./routes/analytics";
import { anomaliesRoutes } from "./routes/anomalies";
import { budgetsRoutes } from "./routes/budgets";
import { complianceRoutes } from "./routes/compliance";
import { costsRoutes } from "./routes/costs";
import { dashboardRoutes } from "./routes/dashboard";
import { devAuthRoutes } from "./routes/dev-auth";
import { healthRoutes } from "./routes/health";
import { integrationHooks } from "./routes/integration-hooks";
import { integrationsRoutes } from "./routes/integrations";
import { kpiRoutes } from "./routes/kpis";
import { orgRoutes } from "./routes/org";
import { recommendationsRoutes } from "./routes/recommendations";
import { resourcesRoutes } from "./routes/resources";
import { simulationRoutes } from "./routes/simulation";
import { whatIfRoutes } from "./routes/what-if";

export interface AppDeps {
  db: Database;
  config: Config;
  logger?: FastifyServerOptions["logger"];
  /** Enqueues background jobs. Null: scan/rollback/simulation answer 503. */
  jobs?: PipelineClient | null;
  /** Override bearer-token verification (tests). Defaults to AUTH_MODE's verifier. */
  verifyToken?: TokenVerifier;
  /** Slack/Teams/email. Defaults to what the config enables. */
  notify?: NotifyServices;
  /** ML service client (cost forecasts). Defaults to ML_SERVICE_URL; null disables it. */
  ml?: MlClient | null;
}

declare module "fastify" {
  interface FastifyInstance {
    jobs: PipelineClient | null;
    /** Shared with the Socket.IO handshake. */
    authenticator: Authenticator;
    /** Slack/Teams/email clients; the embedded pipeline uses the same ones. */
    notify: NotifyServices;
    ml: MlClient | null;
  }
}

export async function buildApp({
  db,
  config,
  logger,
  jobs = null,
  verifyToken,
  notify,
  ml,
}: AppDeps) {
  const app = Fastify({
    logger: logger ?? { level: config.LOG_LEVEL },
    trustProxy: true,
  }).withTypeProvider<ZodTypeProvider>();

  app.decorate("jobs", jobs);
  app.decorate(
    "notify",
    notify ??
      createNotifyServices(config, {
        production: config.NODE_ENV === "production",
        log: (obj, msg) => app.log.info(obj, msg),
      }),
  );
  app.decorate(
    "ml",
    ml === undefined
      ? new MlClient({
          url: config.ML_SERVICE_URL,
          token: config.ML_SERVICE_TOKEN,
          // A page is waiting: fall back to the built-in forecast quickly.
          timeoutMs: 5000,
        })
      : ml,
  );
  const authenticator = new Authenticator(db, verifyToken ?? createTokenVerifier(config));
  app.decorate("authenticator", authenticator);
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  app.setErrorHandler((err, req, reply) => {
    if (hasZodFastifySchemaValidationErrors(err)) {
      return reply.code(400).send({
        statusCode: 400,
        error: "Bad Request",
        message: "Request doesn't match the schema",
        details: err.validation,
      });
    }
    if (isResponseSerializationError(err)) {
      req.log.error({ issues: err.cause.issues }, "response failed schema");
      captureException(err, { route: req.routeOptions.url, method: req.method });
      return reply.code(500).send({
        statusCode: 500,
        error: "Internal Server Error",
        message: "Response doesn't match the schema",
      });
    }
    if (err instanceof HttpError) {
      return reply.code(err.statusCode).send({
        statusCode: err.statusCode,
        error: httpReason(err.statusCode),
        message: err.message,
        ...(err.details === undefined ? {} : { details: err.details }),
      });
    }
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    if (status >= 500) {
      req.log.error(err);
      // Sentry when SENTRY_DSN is set; a no-op otherwise.
      captureException(err, { route: req.routeOptions.url, method: req.method });
    }
    return reply.code(status).send({
      statusCode: status,
      error: httpReason(status),
      message:
        status >= 500 && config.NODE_ENV === "production"
          ? "Internal Server Error"
          : (err as Error).message,
    });
  });

  await app.register(helmet, {
    // Swagger UI needs inline scripts/styles; the API itself serves JSON only.
    contentSecurityPolicy: false,
  });
  await app.register(cors, {
    origin: config.CORS_ORIGINS.split(",").map((o) => o.trim()),
    allowedHeaders: ["content-type", "authorization", ORG_HEADER],
  });
  await app.register(rateLimit, { max: config.RATE_LIMIT_MAX, timeWindow: "1 minute" });

  await app.register(swagger, {
    openapi: {
      info: {
        title: "Tesseract API",
        version: "0.2.0",
        description: "Cloud cost anomaly detection, remediation and FinOps analytics.",
      },
      components: {
        securitySchemes: {
          bearerAuth: {
            type: "http",
            scheme: "bearer",
            description:
              "A JWT from your identity provider (or POST /auth/dev/token in development), or an organization API key (csk_…).",
          },
          orgHeader: {
            type: "apiKey",
            in: "header",
            name: ORG_HEADER,
            description:
              "Organization to act in. Optional for API keys and for users who belong to one organization.",
          },
        },
      },
      security: [{ bearerAuth: [], orgHeader: [] }],
    },
    transform: jsonSchemaTransform,
    transformObject: jsonSchemaTransformObject,
  });
  if (config.API_DOCS) {
    await app.register(swaggerUi, { routePrefix: "/docs" });
  }

  await app.register(authPlugin, { db, authenticator });

  await app.register(healthRoutes, { config });
  // Slack/Teams callbacks: authenticated by platform signatures, not bearer tokens.
  await app.register(integrationHooks, { prefix: "/integrations", db });
  if (config.AUTH_MODE === "dev") {
    await app.register(devAuthRoutes, { prefix: "/auth/dev", config });
  }
  await app.register(
    async (api) => {
      await api.register(accountRoutes, { db });
      await api.register(orgRoutes, { prefix: "/org", config });
      await api.register(dashboardRoutes, { prefix: "/dashboard", config });
      await api.register(resourcesRoutes, { prefix: "/resources" });
      await api.register(anomaliesRoutes, { prefix: "/anomalies" });
      await api.register(actionsRoutes, { prefix: "/actions" });
      await api.register(budgetsRoutes, { prefix: "/budgets" });
      await api.register(costsRoutes, { prefix: "/costs" });
      await api.register(whatIfRoutes, { prefix: "/costs/what-if" });
      await api.register(complianceRoutes, { prefix: "/compliance" });
      await api.register(recommendationsRoutes, { prefix: "/recommendations" });
      await api.register(analyticsRoutes, { prefix: "/analytics" });
      await api.register(kpiRoutes, { prefix: "/analytics/kpis" });
      await api.register(simulationRoutes, { prefix: "/simulation" });
      await api.register(integrationsRoutes, { prefix: "/integrations", db });
    },
    { prefix: "/api" },
  );

  return app;
}

export type App = Awaited<ReturnType<typeof buildApp>>;

function httpReason(status: number): string {
  const reasons: Record<number, string> = {
    400: "Bad Request",
    401: "Unauthorized",
    403: "Forbidden",
    404: "Not Found",
    409: "Conflict",
    429: "Too Many Requests",
    501: "Not Implemented",
    503: "Service Unavailable",
  };
  return reasons[status] ?? (status >= 500 ? "Internal Server Error" : "Error");
}
