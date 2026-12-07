import { trace } from "@opentelemetry/api";
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  PeriodicExportingMetricReader,
} from "@opentelemetry/sdk-metrics";
import { InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import { afterEach, describe, expect, it } from "vitest";
import { captureException, traceJob, traceLogFields } from "./index";
import { startTelemetry, TelemetryEnv, type TelemetryHandle } from "./node";

let handle: TelemetryHandle | null = null;
afterEach(async () => {
  await handle?.shutdown();
  handle = null;
});

const ctx = (attempt: number) => ({ jobId: "collect:org-1", attempt, maxAttempts: 2 });

describe("without configuration", () => {
  it("starts nothing and every helper is a no-op", async () => {
    handle = startTelemetry({ serviceName: "test", env: {} });
    expect(handle).toMatchObject({ tracing: false, metrics: false, errors: false });
    expect(traceLogFields()).toEqual({});
    expect(() => captureException(new Error("x"))).not.toThrow();
    const job = traceJob("collect", async (data: { orgId: string }) => data.orgId);
    await expect(job({ orgId: "org-1" }, ctx(1))).resolves.toBe("org-1");
  });

  it("treats blank variables as unset and validates the rest", () => {
    expect(TelemetryEnv.parse({ SENTRY_DSN: "", OTEL_EXPORTER_OTLP_ENDPOINT: "" })).toMatchObject({
      SENTRY_DSN: undefined,
      OTEL_EXPORTER_OTLP_ENDPOINT: undefined,
    });
    expect(() => startTelemetry({ serviceName: "t", env: { SENTRY_DSN: "not a url" } })).toThrow(
      /SENTRY_DSN/,
    );
  });

  it("honours OTEL_SDK_DISABLED", () => {
    handle = startTelemetry({
      serviceName: "t",
      env: { OTEL_SDK_DISABLED: "true", OTEL_EXPORTER_OTLP_ENDPOINT: "http://localhost:4318" },
    });
    expect(handle.tracing).toBe(false);
  });
});

describe("with OpenTelemetry and Sentry", () => {
  it("traces jobs, records their duration and reports the final failure", async () => {
    const spans = new InMemorySpanExporter();
    // Exports wait for the resource's async attributes: flush before reading.
    const spanProcessor = new SimpleSpanProcessor({ exporter: spans });
    const metricExporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
    const reader = new PeriodicExportingMetricReader({
      exporter: metricExporter,
      exportIntervalMillis: 60_000,
    });
    const events: { message?: string; tags?: Record<string, unknown>; contexts?: unknown }[] = [];
    handle = startTelemetry({
      serviceName: "tesseract-test",
      env: { NODE_ENV: "test", SENTRY_DSN: "https://public@o0.ingest.sentry.io/1" },
      spanProcessor,
      metricReader: reader,
      sentryBeforeSend: (event) => {
        events.push({
          message: event.exception?.values?.[0]?.value,
          tags: event.tags,
          contexts: event.contexts?.tesseract,
        });
        return null; // never leaves the process
      },
    });
    expect(handle).toMatchObject({ tracing: true, metrics: true, errors: true });

    const ok = traceJob("detect", async () => traceLogFields());
    const fields = await ok({ orgId: "org-1" }, ctx(1));
    expect(fields.trace_id).toMatch(/^[0-9a-f]{32}$/);

    const failing = traceJob("execute", async (_: { orgId: string }) => {
      throw new Error("cloud said no");
    });
    await expect(failing({ orgId: "org-1" }, ctx(1))).rejects.toThrow("cloud said no");
    expect(events).toHaveLength(0); // a retry follows; nothing reported yet
    await expect(failing({ orgId: "org-1" }, ctx(2))).rejects.toThrow("cloud said no");
    await new Promise((r) => setTimeout(r, 50));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      message: "cloud said no",
      contexts: { job: "execute", orgId: "org-1", attempt: 2 },
    });
    expect(events[0]!.tags?.trace_id).toMatch(/^[0-9a-f]{32}$/);

    await spanProcessor.forceFlush();
    const finished = spans.getFinishedSpans();
    expect(finished.map((s) => s.name)).toEqual(["job detect", "job execute", "job execute"]);
    expect(finished[0]!.attributes).toMatchObject({
      "tesseract.job.name": "detect",
      "tesseract.org_id": "org-1",
    });
    expect(finished[0]!.resource.attributes["service.name"]).toBe("tesseract-test");
    expect(finished[1]!.status.code).toBe(2); // ERROR

    await reader.forceFlush();
    const points = metricExporter
      .getMetrics()
      .flatMap((m) => m.scopeMetrics.flatMap((s) => s.metrics))
      .filter((m) => m.descriptor.name === "tesseract.job.duration")
      .flatMap((m) => m.dataPoints.map((p) => p.attributes));
    expect(points).toEqual(
      expect.arrayContaining([
        { "tesseract.job.name": "detect", outcome: "success" },
        { "tesseract.job.name": "execute", outcome: "failure" },
      ]),
    );
    expect(trace.getActiveSpan()).toBeUndefined();
  });
});
