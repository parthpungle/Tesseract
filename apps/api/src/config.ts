import { NotifyEnv } from "@cloudsnip/notify";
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
     * How bearer tokens are verified (API keys work in both modes).
     * oidc: JWTs from your identity provider (WorkOS, Clerk, Auth0, …),
     *   checked against its JWKS, issuer and audience.
     * dev: HS256 tokens from POST /auth/dev/token, signed with
     *   DEV_AUTH_SECRET. Refused when NODE_ENV=production.
     */
    AUTH_MODE: z.enum(["dev", "oidc"]).default("dev"),
    DEV_AUTH_SECRET: z
      .string()
      .min(32, "DEV_AUTH_SECRET needs at least 32 characters")
      .default("cloudsnip-local-development-secret-do-not-deploy"),
    /** Expected `iss` claim, e.g. https://api.workos.com/user_management/<client_id>. */
    AUTH_ISSUER: z.string().optional(),
    /** Expected `aud` claim. Leave unset if your provider doesn't set one. */
    AUTH_AUDIENCE: z.string().optional(),
    /** Public keys, e.g. https://api.workos.com/sso/jwks/<client_id> or https://<clerk-domain>/.well-known/jwks.json. */
    AUTH_JWKS_URL: z.url().optional(),
    /** Claim holding the user's email. Add it (and email_verified) to the provider's token template. */
    AUTH_EMAIL_CLAIM: z.string().default("email"),
    /** How long invites stay valid. */
    INVITE_TTL_HOURS: z.coerce.number().int().positive().default(168),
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
  // Slack, Teams, email; WEB_APP_URL (invite and notification links) and PUBLIC_API_URL.
  .extend(NotifyEnv.shape)
  .refine((e) => !(e.NODE_ENV === "production" && e.AUTH_MODE === "dev"), {
    message: "AUTH_MODE=dev must not be used in production",
    path: ["AUTH_MODE"],
  })
  .refine((e) => e.AUTH_MODE !== "oidc" || Boolean(e.AUTH_ISSUER && e.AUTH_JWKS_URL), {
    message: "AUTH_MODE=oidc needs AUTH_ISSUER and AUTH_JWKS_URL",
    path: ["AUTH_JWKS_URL"],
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
