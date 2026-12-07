/**
 * Composes the API with its background-job wiring (see WORKER_MODE in config.ts).
 */
import type { Database } from "@cloudsnip/db";
import {
  createPipeline,
  InMemoryQueue,
  type JobQueue,
  type Logger,
  pipelineClient,
  pipelineConfigFromEnv,
} from "@cloudsnip/pipeline";
import type { FastifyServerOptions } from "fastify";
import type { Redis } from "ioredis";
import { buildApp } from "./app";
import type { Config } from "./config";
import { attachRealtime } from "./realtime";

export async function createServer(opts: {
  db: Database;
  config: Config;
  logger?: FastifyServerOptions["logger"];
}) {
  const { db, config } = opts;
  let queue: JobQueue | null = null;
  let redis: Redis | null = null;
  // The app's logger exists only after buildApp; job errors before that are impossible.
  let log: Logger | null = null;

  if (config.WORKER_MODE === "external") {
    const { BullQueue, redisConnection } = await import("@cloudsnip/pipeline/redis");
    redis = redisConnection(config.REDIS_URL!);
    queue = new BullQueue(redis);
  } else if (config.WORKER_MODE === "embedded") {
    queue = new InMemoryQueue({
      onError: (err, job) =>
        log?.warn({ job: job.name, attempt: job.attempt, err: String(err) }, "job failed"),
    });
  }

  const app = await buildApp({ ...opts, jobs: queue ? pipelineClient(queue) : null });
  const realtime = attachRealtime(app, { config, redis });

  if (config.WORKER_MODE === "embedded" && queue) {
    const logger = app.log as unknown as Logger;
    log = logger;
    const pipeline = createPipeline({
      db,
      queue,
      publisher: realtime.publisher,
      config: pipelineConfigFromEnv(config),
      logger,
      notify: app.notify,
    });
    await pipeline.start();
    app.log.warn(
      "Background jobs run inside the API on an in-memory queue (WORKER_MODE=embedded). Use Redis + apps/worker in production.",
    );
  }

  app.addHook("onClose", async () => {
    await queue?.close();
    await redis?.quit();
  });
  return { app, realtime };
}
