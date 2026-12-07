/**
 * Redis-backed implementations: BullMQ for jobs, @socket.io/redis-emitter for
 * realtime events. Separate entry point (`@tesseract/pipeline/redis`) so
 * code that never touches Redis doesn't load it.
 *
 * NOTE: not exercised by the automated tests (they use InMemoryQueue); run
 * against a real Redis before relying on it.
 */
import { Emitter } from "@socket.io/redis-emitter";
import { type Job, Queue, Worker } from "bullmq";
import { BullMQOtel } from "bullmq-otel";
import { Redis } from "ioredis";
import type { Logger } from "./context";
import { orgRoom, type RealtimeEvent, type RealtimePublisher } from "./events";
import {
  DEFAULT_ATTEMPTS,
  DEFAULT_BACKOFF_MS,
  type JobData,
  type JobHandler,
  type JobHandlers,
  type JobName,
  type JobOptions,
  type JobQueue,
} from "./queue";

export const QUEUE_NAME = "tesseract";

/**
 * Carries the trace context from the producer (API) into the job (worker),
 * so a scan request and the jobs it causes share one trace. A no-op unless
 * OpenTelemetry was started (see @tesseract/telemetry/node).
 */
const telemetry = () => new BullMQOtel(QUEUE_NAME);

/** BullMQ needs `maxRetriesPerRequest: null` on connections that block. */
export function redisConnection(url: string): Redis {
  return new Redis(url, { maxRetriesPerRequest: null });
}

/** BullMQ reserves ':' in job ids. */
const safeId = (id: string) => id.replaceAll(":", "|");

export interface BullQueueOptions {
  concurrency?: number;
  logger?: Logger;
}

export class BullQueue implements JobQueue {
  private readonly queue: Queue;
  private worker: Worker | null = null;

  constructor(
    private readonly connection: Redis,
    private readonly opts: BullQueueOptions = {},
  ) {
    this.queue = new Queue(QUEUE_NAME, {
      connection,
      telemetry: telemetry(),
      defaultJobOptions: {
        attempts: DEFAULT_ATTEMPTS,
        backoff: { type: "exponential", delay: DEFAULT_BACKOFF_MS },
        // Completed jobs are dropped so the same jobId can be queued again later.
        removeOnComplete: true,
        removeOnFail: { count: 1_000, age: 7 * 24 * 3600 },
      },
    });
  }

  async add<N extends JobName>(name: N, data: JobData[N], opts: JobOptions = {}): Promise<void> {
    await this.queue.add(name, data, {
      ...(opts.jobId ? { jobId: safeId(opts.jobId) } : {}),
      ...(opts.delayMs ? { delay: opts.delayMs } : {}),
      ...(opts.attempts ? { attempts: opts.attempts } : {}),
      ...(opts.backoffMs ? { backoff: { type: "exponential", delay: opts.backoffMs } } : {}),
    });
  }

  async repeat<N extends JobName>(name: N, data: JobData[N], everyMs: number, key: string) {
    await this.queue.upsertJobScheduler(safeId(key), { every: everyMs }, { name, data });
  }

  process(handlers: JobHandlers): void {
    if (this.worker) return;
    // Workers block on Redis, so they get their own connection.
    this.worker = new Worker(
      QUEUE_NAME,
      async (job: Job) => {
        const handler = handlers[job.name as JobName] as JobHandler<JobName> | undefined;
        if (!handler) throw new Error(`No handler for job ${job.name}`);
        return handler(job.data as never, {
          jobId: job.id ?? job.name,
          attempt: job.attemptsMade + 1,
          maxAttempts: job.opts.attempts ?? 1,
        });
      },
      {
        connection: this.connection.duplicate(),
        concurrency: this.opts.concurrency ?? 4,
        telemetry: telemetry(),
      },
    );
    this.worker.on("failed", (job, err) =>
      this.opts.logger?.error(
        { job: job?.name, jobId: job?.id, attempt: job?.attemptsMade, err: err.message },
        "job failed",
      ),
    );
  }

  async close(): Promise<void> {
    await this.worker?.close();
    await this.queue.close();
  }
}

export class RedisPublisher implements RealtimePublisher {
  private readonly emitter: Emitter;
  constructor(client: Redis) {
    this.emitter = new Emitter(client);
  }
  publish(orgId: string, event: RealtimeEvent): void {
    this.emitter.to(orgRoom(orgId)).emit(event.type, event.data);
  }
}
