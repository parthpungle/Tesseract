/**
 * CloudSnip worker: consumes the BullMQ queue (collect → detect → plan →
 * execute, rollbacks, expiry, budgets, intelligence, simulations) and
 * publishes realtime events through Redis to every API instance.
 *
 * Run several replicas for throughput; job ids and conditional status
 * updates keep work from being done twice.
 */
import { createDb } from "@cloudsnip/db";
import { createNotifyServices } from "@cloudsnip/notify";
import { createPipeline, pipelineConfigFromEnv } from "@cloudsnip/pipeline";
import { BullQueue, RedisPublisher, redisConnection } from "@cloudsnip/pipeline/redis";
import pino from "pino";
import { loadConfig } from "./config";

const config = loadConfig();
const logger = pino({
  level: config.LOG_LEVEL,
  ...(config.NODE_ENV === "development" ? { transport: { target: "pino-pretty" } } : {}),
});

const { db, close: closeDb } = createDb(config.DATABASE_URL);
const redis = redisConnection(config.REDIS_URL);
const queue = new BullQueue(redis, { concurrency: config.WORKER_CONCURRENCY, logger });
const publisher = new RedisPublisher(redis.duplicate());

const pipeline = createPipeline({
  db,
  queue,
  publisher,
  config: pipelineConfigFromEnv(config),
  logger,
  notify: createNotifyServices(config, {
    production: config.NODE_ENV === "production",
    log: (obj, msg) => logger.info(obj, msg),
  }),
});
await pipeline.start();

let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    logger.info({ signal }, "shutting down: finishing running jobs");
    void queue
      .close()
      .then(() => redis.quit())
      .then(() => closeDb())
      .then(() => process.exit(0))
      .catch((err: unknown) => {
        logger.error({ err }, "shutdown failed");
        process.exit(1);
      });
  });
}
