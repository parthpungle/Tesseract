/**
 * Job queue abstraction. Production uses BullMQ on Redis (./redis.ts); tests
 * and Redis-less development use `InMemoryQueue`, which runs jobs in-process
 * with the same dedupe (jobId), delay and retry semantics.
 */
import type { NotifyEvent } from "./jobs/notify";
import type { SimulationScenario } from "./simulation";

/** Who asked for a job, recorded in the action audit trail. */
export type RequestedBy =
  | { type: "user"; userId: string }
  | { type: "api_key"; apiKeyId: string }
  /** A member who clicked a button in Slack or Teams. */
  | { type: "slack" | "teams"; userId: string };

export interface JobData {
  /** Fan-out: enqueue collection for every enabled cloud account. */
  tick: Record<string, never>;
  /** Queue collection for one organization (manual "scan now"). */
  scan: { orgId: string };
  collect: { orgId: string; accountId: string };
  detect: { orgId: string };
  plan: { orgId: string };
  execute: { orgId: string; actionId: string };
  rollback: { orgId: string; actionId: string; requestedBy: RequestedBy | null };
  "expire-action": { orgId: string; actionId: string };
  budgets: { orgId: string };
  intelligence: { orgId: string };
  simulate: { orgId: string; scenario: SimulationScenario | null; trigger: "auto" | "manual" };
  "simulate-tick": Record<string, never>;
  prune: Record<string, never>;
  /** Send or update notifications about one anomaly, action or budget alert. */
  notify: { orgId: string; event: NotifyEvent };
}
export type JobName = keyof JobData;

export interface JobOptions {
  /** Jobs with the same id are deduplicated while one is waiting or running. */
  jobId?: string;
  delayMs?: number;
  /** Total tries including the first. Default 3. */
  attempts?: number;
  /** Base for exponential backoff between tries. Default 5s. */
  backoffMs?: number;
}

export interface JobContext {
  jobId: string;
  /** 1-based. */
  attempt: number;
  maxAttempts: number;
}

export type JobHandler<N extends JobName> = (data: JobData[N], ctx: JobContext) => Promise<unknown>;
export type JobHandlers = { [N in JobName]: JobHandler<N> };

export interface JobQueue {
  add<N extends JobName>(name: N, data: JobData[N], opts?: JobOptions): Promise<void>;
  /** Run `name` every `everyMs`. `key` makes the schedule idempotent across restarts. */
  repeat<N extends JobName>(name: N, data: JobData[N], everyMs: number, key: string): Promise<void>;
  /** Start consuming. Producer-only queues (the API in external-worker mode) never call this. */
  process(handlers: JobHandlers): void;
  close(): Promise<void>;
}

export const DEFAULT_ATTEMPTS = 3;
export const DEFAULT_BACKOFF_MS = 5_000;

interface PendingJob {
  name: JobName;
  data: unknown;
  id: string;
  attempt: number;
  maxAttempts: number;
  backoffMs: number;
  readyAt: number;
  timer?: ReturnType<typeof setTimeout>;
}

export interface InMemoryQueueOptions {
  /**
   * true (default): jobs run on timers like a real queue.
   * false: nothing runs until `drain()`; delays are honoured against `now()`.
   * Tests use false for deterministic ordering.
   */
  autoRun?: boolean;
  now?: () => number;
  onError?: (err: unknown, job: { name: JobName; id: string; attempt: number }) => void;
}

export class InMemoryQueue implements JobQueue {
  private handlers: JobHandlers | null = null;
  private readonly pending = new Map<string, PendingJob>();
  private readonly running = new Set<string>();
  private readonly intervals: ReturnType<typeof setInterval>[] = [];
  private seq = 0;
  private closed = false;
  /** Completed and failed job names, oldest first. For tests and debugging. */
  readonly history: { name: JobName; id: string; ok: boolean }[] = [];

  constructor(private readonly opts: InMemoryQueueOptions = {}) {}

  private get autoRun() {
    return this.opts.autoRun ?? true;
  }
  private now() {
    return this.opts.now?.() ?? Date.now();
  }

  async add<N extends JobName>(name: N, data: JobData[N], opts: JobOptions = {}): Promise<void> {
    if (this.closed) return;
    const id = opts.jobId ?? `${name}:${++this.seq}`;
    if (this.pending.has(id) || this.running.has(id)) return;
    const job: PendingJob = {
      name,
      data,
      id,
      attempt: 1,
      maxAttempts: opts.attempts ?? DEFAULT_ATTEMPTS,
      backoffMs: opts.backoffMs ?? DEFAULT_BACKOFF_MS,
      readyAt: this.now() + (opts.delayMs ?? 0),
    };
    this.pending.set(id, job);
    this.arm(job);
  }

  async repeat<N extends JobName>(name: N, data: JobData[N], everyMs: number, key: string) {
    if (!this.autoRun || this.closed) return;
    const t = setInterval(
      () => void this.add(name, data, { jobId: `${key}:${this.now()}` }),
      everyMs,
    );
    t.unref?.();
    this.intervals.push(t);
  }

  process(handlers: JobHandlers): void {
    this.handlers = handlers;
    for (const job of this.pending.values()) this.arm(job);
  }

  private arm(job: PendingJob) {
    if (!this.autoRun || !this.handlers || job.timer) return;
    job.timer = setTimeout(() => void this.run(job), Math.max(0, job.readyAt - this.now()));
    job.timer.unref?.();
  }

  private async run(job: PendingJob): Promise<void> {
    if (!this.handlers || this.closed) return;
    this.pending.delete(job.id);
    this.running.add(job.id);
    const handler = this.handlers[job.name] as JobHandler<JobName>;
    try {
      await handler(job.data as never, {
        jobId: job.id,
        attempt: job.attempt,
        maxAttempts: job.maxAttempts,
      });
      this.history.push({ name: job.name, id: job.id, ok: true });
    } catch (err) {
      this.opts.onError?.(err, { name: job.name, id: job.id, attempt: job.attempt });
      if (job.attempt < job.maxAttempts) {
        const retry: PendingJob = {
          ...job,
          timer: undefined,
          attempt: job.attempt + 1,
          readyAt: this.now() + job.backoffMs * 2 ** (job.attempt - 1),
        };
        this.running.delete(job.id);
        this.pending.set(job.id, retry);
        this.arm(retry);
        return;
      }
      this.history.push({ name: job.name, id: job.id, ok: false });
    } finally {
      // A retry re-registered the id in `pending`; only the final outcome clears `running`.
      if (!this.pending.has(job.id)) this.running.delete(job.id);
    }
  }

  /**
   * Run every job that is due, including jobs those jobs enqueue, until none
   * is due. Retries are due immediately. Only for `autoRun: false`.
   */
  async drain(maxJobs = 1_000): Promise<void> {
    if (!this.handlers) throw new Error("process() must be called before drain()");
    for (let n = 0; n < maxJobs; n++) {
      const due = [...this.pending.values()]
        .filter((j) => j.readyAt <= this.now() || j.attempt > 1)
        .sort((a, b) => a.readyAt - b.readyAt)[0];
      if (!due) return;
      await this.run(due);
    }
    throw new Error(`drain() exceeded ${maxJobs} jobs; is a job re-enqueueing itself?`);
  }

  /** Names of jobs waiting to run (due or delayed). */
  waiting(): { name: JobName; id: string; readyAt: number }[] {
    return [...this.pending.values()].map(({ name, id, readyAt }) => ({ name, id, readyAt }));
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const t of this.intervals) clearInterval(t);
    for (const j of this.pending.values()) if (j.timer) clearTimeout(j.timer);
    this.pending.clear();
  }
}
