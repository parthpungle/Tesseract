/**
 * Starts tracing, metrics and error reporting when configured
 * (OTEL_EXPORTER_OTLP_ENDPOINT, SENTRY_DSN); does nothing otherwise.
 * main.ts imports this first. No top-level await here: later imports must
 * not run before this module finishes.
 */
import { startTelemetry } from "@tesseract/telemetry/node";

export const telemetry = startTelemetry({ serviceName: "tesseract-worker" });
