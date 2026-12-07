/**
 * Telemetry helpers that cost nothing when telemetry is off.
 *
 * This entry only depends on `@opentelemetry/api`: without a started SDK
 * (see `@tesseract/telemetry/node`) every tracer and meter is a no-op and
 * `captureException` does nothing. Libraries (the pipeline) import this one;
 * only the app entry points import the SDK.
 */
import {
  type Attributes,
  type Histogram,
  isSpanContextValid,
  metrics,
  SpanKind,
  SpanStatusCode,
  trace,
} from "@opentelemetry/api";

export const INSTRUMENTATION_SCOPE = "tesseract";

// ─── Error reporting ──────────────────────────────────────────────────────────

export type ErrorReporter = (err: unknown, context?: Record<string, unknown>) => void;
let reporter: ErrorReporter | null = null;

/** Installed by `startTelemetry` when SENTRY_DSN is set. */
export function setErrorReporter(next: ErrorReporter | null): void {
  reporter = next;
}

/** Report an unexpected error (Sentry when configured). Never throws. */
export function captureException(err: unknown, context?: Record<string, unknown>): void {
  try {
    reporter?.(err, context);
  } catch {
    // Reporting must never break the caller.
  }
}

// ─── Logs ─────────────────────────────────────────────────────────────────────

/**
 * pino `mixin`: puts the active trace and span ids on every log line, so a
 * log search jumps straight to the trace. Empty when no span is active.
 */
export function traceLogFields(): Record<string, string> {
  const span = trace.getActiveSpan();
  if (!span) return {};
  const ctx = span.spanContext();
  if (!isSpanContextValid(ctx)) return {};
  return {
    trace_id: ctx.traceId,
    span_id: ctx.spanId,
    trace_flags: `0${ctx.traceFlags.toString(16)}`,
  };
}

// ─── Jobs ─────────────────────────────────────────────────────────────────────

export interface JobRunContext {
  jobId: string;
  attempt: number;
  maxAttempts: number;
}

// Created on first use: the global meter is a no-op until the SDK starts, and
// a no-op instrument stays one even after it does.
let jobDuration: Histogram | null = null;
function jobDurationHistogram(): Histogram {
  jobDuration ??= metrics
    .getMeter(INSTRUMENTATION_SCOPE)
    .createHistogram("tesseract.job.duration", {
      description: "Pipeline job run time, by job name and outcome",
      unit: "s",
    });
  return jobDuration;
}

/** Forget cached instruments (tests that start and stop the SDK). */
export function resetInstruments(): void {
  jobDuration = null;
}

/**
 * Wrap a job handler: one span per run, a duration histogram, and an error
 * report when the last attempt fails (earlier failures are retried).
 */
export function traceJob<D, C extends JobRunContext, R>(
  name: string,
  handler: (data: D, ctx: C) => Promise<R>,
): (data: D, ctx: C) => Promise<R> {
  return (data, ctx) => {
    const orgId =
      data && typeof data === "object" && "orgId" in data ? String(data.orgId) : undefined;
    const attributes: Attributes = {
      "tesseract.job.name": name,
      "tesseract.job.id": ctx.jobId,
      "tesseract.job.attempt": ctx.attempt,
      ...(orgId ? { "tesseract.org_id": orgId } : {}),
    };
    return trace
      .getTracer(INSTRUMENTATION_SCOPE)
      .startActiveSpan(`job ${name}`, { kind: SpanKind.CONSUMER, attributes }, async (span) => {
        const started = performance.now();
        let outcome: "success" | "failure" = "success";
        try {
          return await handler(data, ctx);
        } catch (err) {
          outcome = "failure";
          span.recordException(err instanceof Error ? err : String(err));
          span.setStatus({ code: SpanStatusCode.ERROR, message: String(err) });
          if (ctx.attempt >= ctx.maxAttempts) {
            captureException(err, { job: name, jobId: ctx.jobId, attempt: ctx.attempt, orgId });
          }
          throw err;
        } finally {
          span.end();
          jobDurationHistogram().record((performance.now() - started) / 1000, {
            "tesseract.job.name": name,
            outcome,
          });
        }
      });
  };
}
