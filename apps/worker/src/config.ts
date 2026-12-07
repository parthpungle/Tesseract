import { NotifyEnv } from "@cloudsnip/notify";
import { PipelineEnv } from "@cloudsnip/pipeline";
import { z } from "zod";

const Env = PipelineEnv.extend({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  DATABASE_URL: z.string().min(1),
  /** BullMQ queue + Socket.IO fan-out. The worker can't run without it. */
  REDIS_URL: z.string().min(1),
  WORKER_CONCURRENCY: z.coerce.number().int().positive().default(4),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
})
  // Slack/Teams/email: same values as the API, which handles the callbacks.
  .extend(NotifyEnv.shape);
export type WorkerConfig = z.infer<typeof Env>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
  const parsed = Env.safeParse(env);
  if (!parsed.success) throw new Error(`Invalid environment:\n${z.prettifyError(parsed.error)}`);
  return parsed.data;
}
