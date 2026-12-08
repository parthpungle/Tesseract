/**
 * Starts OpenTelemetry (traces and metrics over OTLP) and Sentry (errors)
 * for a Node service. Both are off unless configured:
 *
 *   OTEL_EXPORTER_OTLP_ENDPOINT   traces + metrics to an OTLP/HTTP collector
 *                                 (Grafana Alloy/Tempo, Datadog Agent, Honeycomb…)
 *   OTEL_EXPORTER_OTLP_TRACES_ENDPOINT / _METRICS_ENDPOINT   one signal only
 *   OTEL_EXPORTER_OTLP_HEADERS    e.g. auth headers, read by the exporters
 *   SENTRY_DSN                    error reporting
 *
 * Call `startTelemetry` before the app imports Fastify (see each app's
 * src/instrument.ts): the HTTP instrumentation patches `http` as Fastify
 * requires it. Fastify routes are traced through @fastify/otel, outgoing
 * `fetch` (ML service, Slack, Resend) through the undici instrumentation, and
 * jobs through `traceJob`. Sentry runs errors-only and never installs its own
 * tracer provider, so the two don't compete.
 */
import { FastifyOtelInstrumentation } from "@fastify/otel";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-proto";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import { HttpInstrumentation } from "@opentelemetry/instrumentation-http";
import { UndiciInstrumentation } from "@opentelemetry/instrumentation-undici";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { type IMetricReader, PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import { NodeSDK } from "@opentelemetry/sdk-node";
import { BatchSpanProcessor, type SpanProcessor } from "@opentelemetry/sdk-trace";
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from "@opentelemetry/semantic-conventions";
import * as Sentry from "@sentry/node";
import { z } from "zod";
import { resetInstruments, setErrorReporter, traceLogFields } from "./index";

const blankToUndefined = (v: unknown) => (v === "" ? undefined : v);
const optionalUrl = z.preprocess(blankToUndefined, z.url().optional());
const optionalString = z.preprocess(blankToUndefined, z.string().optional());

export const TelemetryEnv = z.object({
  NODE_ENV: z.string().default("development"),
  /** Build version (e.g. the git SHA the image was built from): service.version and the Sentry release. */
  APP_VERSION: optionalString,
  /** Standard OTel kill switch. */
  OTEL_SDK_DISABLED: z.stringbool().default(false),
  OTEL_EXPORTER_OTLP_ENDPOINT: optionalUrl,
  OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: optionalUrl,
  OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: optionalUrl,
  /** Overrides the service name each app passes in. */
  OTEL_SERVICE_NAME: optionalString,
  OTEL_METRIC_EXPORT_INTERVAL: z.coerce.number().int().positive().default(60_000),
  SENTRY_DSN: optionalUrl,
  /** Defaults to NODE_ENV. */
  SENTRY_ENVIRONMENT: optionalString,
  /** Defaults to APP_VERSION. */
  SENTRY_RELEASE: optionalString,
});
export type TelemetryEnv = z.infer<typeof TelemetryEnv>;

export interface TelemetryOptions {
  serviceName: string;
  /** Defaults to APP_VERSION. */
  serviceVersion?: string;
  env?: NodeJS.ProcessEnv;
  /** Tests: replace the OTLP span exporter/processor. */
  spanProcessor?: SpanProcessor;
  /** Tests: replace the OTLP metric reader. */
  metricReader?: IMetricReader;
  /** Tests: inspect or drop Sentry events. */
  sentryBeforeSend?: Parameters<typeof Sentry.init>[0] extends infer O
    ? O extends { beforeSend?: infer B }
      ? B
      : never
    : never;
}

export interface TelemetryHandle {
  tracing: boolean;
  metrics: boolean;
  errors: boolean;
  /** Flushes pending spans, metrics and events. Safe to call when everything is off. */
  shutdown(): Promise<void>;
}

/** Requests that only make noise in traces. */
const IGNORED_PATHS = new Set(["/health", "/healthz", "/ready"]);

export function startTelemetry(opts: TelemetryOptions): TelemetryHandle {
  const parsed = TelemetryEnv.safeParse(opts.env ?? process.env);
  if (!parsed.success) {
    throw new Error(`Invalid telemetry environment:\n${z.prettifyError(parsed.error)}`);
  }
  const env = parsed.data;
  const otelOn = !env.OTEL_SDK_DISABLED;
  const tracing =
    otelOn &&
    Boolean(
      opts.spanProcessor ||
        env.OTEL_EXPORTER_OTLP_ENDPOINT ||
        env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT,
    );
  const metrics =
    otelOn &&
    Boolean(
      opts.metricReader ||
        env.OTEL_EXPORTER_OTLP_ENDPOINT ||
        env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT,
    );
  const errors = Boolean(env.SENTRY_DSN);
  const version = opts.serviceVersion ?? env.APP_VERSION;
  const release = env.SENTRY_RELEASE ?? version;

  let sdk: NodeSDK | null = null;
  if (tracing || metrics) {
    resetInstruments();
    sdk = new NodeSDK({
      resource: resourceFromAttributes({
        [ATTR_SERVICE_NAME]: env.OTEL_SERVICE_NAME ?? opts.serviceName,
        ...(version ? { [ATTR_SERVICE_VERSION]: version } : {}),
        "deployment.environment.name": env.NODE_ENV,
      }),
      // Exporters read OTEL_EXPORTER_OTLP_* (endpoint, headers, timeout) themselves.
      spanProcessors: tracing
        ? [opts.spanProcessor ?? new BatchSpanProcessor({ exporter: new OTLPTraceExporter() })]
        : [],
      metricReaders: metrics
        ? [
            opts.metricReader ??
              new PeriodicExportingMetricReader({
                exporter: new OTLPMetricExporter(),
                exportIntervalMillis: env.OTEL_METRIC_EXPORT_INTERVAL,
              }),
          ]
        : [],
      instrumentations: [
        new HttpInstrumentation({
          ignoreIncomingRequestHook: (req) => IGNORED_PATHS.has((req.url ?? "").split("?")[0]!),
        }),
        new UndiciInstrumentation(),
        // Hooks every Fastify instance as it's created (diagnostics channel), no plugin call.
        new FastifyOtelInstrumentation({ registerOnInitialization: true }) as never,
      ],
    });
    sdk.start();
  }

  if (errors) {
    Sentry.initWithoutDefaultIntegrations({
      dsn: env.SENTRY_DSN,
      environment: env.SENTRY_ENVIRONMENT ?? env.NODE_ENV,
      ...(release ? { release } : {}),
      // Errors only: tracing stays with OpenTelemetry above.
      enableOpenTelemetrySetup: false,
      enableRuntimeChannelInjection: false,
      // Never attach user details; events carry org/job ids from the context instead.
      dataCollection: { userInfo: false },
      integrations: [
        Sentry.onUncaughtExceptionIntegration(),
        Sentry.onUnhandledRejectionIntegration(),
        Sentry.linkedErrorsIntegration(),
        Sentry.contextLinesIntegration(),
        Sentry.nodeContextIntegration(),
      ],
      ...(opts.sentryBeforeSend ? { beforeSend: opts.sentryBeforeSend } : {}),
    });
    setErrorReporter((err, context) => {
      Sentry.withScope((scope) => {
        if (context) scope.setContext("tesseract", context);
        // Links the Sentry event to the trace in your tracing backend.
        const ids = traceLogFields();
        if (ids.trace_id) scope.setTag("trace_id", ids.trace_id);
        Sentry.captureException(err);
      });
    });
  }

  return {
    tracing,
    metrics,
    errors,
    async shutdown() {
      setErrorReporter(null);
      await Promise.allSettled([sdk?.shutdown(), errors ? Sentry.close(2_000) : undefined]);
      resetInstruments();
    },
  };
}
