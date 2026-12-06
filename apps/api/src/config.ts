import { PipelineEnv } from "@cloudsnip/pipeline";
import { z } from "zod";

const Env = PipelineEnv.omit({ ML_SERVICE_URL: true })
  .extend({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    HOST: z.string().default("0.0.0.0"),
    PORT: z.coerce.number().int().positive().default(4100),
    DATABASE_URL: z.string().optional(),
    ML_SERVICE_URL: z.url().default("http://localhost:5001"),
    /** Comma-separated list of allowed browser origins. */
    CORS_ORIGINS: z.string().default("http://localhost:5173"),
    /**
     * How the request's organization is resolved.
     * dev-header: trust the `x-org-id` header (and Socket.IO `auth.orgId`).
     * Development only; replaced by JWT auth (WorkOS/Clerk) in phase 4.
     */
    AUTH_MODE: z.enum(["dev-header"]).default("dev-header"),
    RATE_LIMIT_MAX: z.coerce.number().int().positive().default(300),
    LOG_LEVEL: z
      .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
      .default("info"),
    /** Serve Swagger UI at /docs. */
    API_DOCS: z.stringbool().default(true),
    /** BullMQ queue and Socket.IO fan-out across API instances. */
    REDIS_URL: z.string().optional(),
    /**
     * Where background jobs run.
     * embedded: inside this process, on an in-memory queue (development, no Redis).
     * external: in apps/worker via Redis; this API only enqueues.
     * off: no jobs; scan/rollback/simulation endpoints answer 503.
     * Default: external when REDIS_URL is set, otherwise embedded.
     */
    WORKER_MODE: z.enum(["embedded", "external", "off"]).optional(),
  })
  .refine((e) => !(e.NODE_ENV === "production" && e.AUTH_MODE === "dev-header"), {
    message: "AUTH_MODE=dev-header must not be used in production",
    path: ["AUTH_MODE"],
  })
  .refine((e) => e.WORKER_MODE !== "external" || Boolean(e.REDIS_URL), {
    message: "WORKER_MODE=external needs REDIS_URL",
    path: ["REDIS_URL"],
  })
  .transform((e) => ({
    ...e,
    WORKER_MODE: e.WORKER_MODE ?? (e.REDIS_URL ? ("external" as const) : ("embedded" as const)),
  }));

export type Config = z.infer<typeof Env>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = Env.safeParse(env);
  if (!parsed.success) {
    throw new Error(`Invalid environment:\n${z.prettifyError(parsed.error)}`);
  }
  return parsed.data;
}
