/**
 * Client for the ML service (services/ml).
 *
 * The schemas mirror the service's pydantic models. Both sides are tested
 * against the JSON fixtures in services/ml/contract/, so a field renamed on
 * one side fails a test on the other. Requests are strict (the service
 * rejects unknown fields); responses tolerate fields added later.
 *
 * Callers treat every failure as "no ML opinion": detection carries on with
 * the rule layer, forecasts fall back to Holt smoothing.
 */
import { z } from "zod";

const Metric = z.number().nonnegative();

export const MlMetricPoint = z.strictObject({
  resource_id: z.string(),
  resource_type: z.string(),
  timestamp: z.string(),
  cpu_utilization: Metric,
  invocation_count: Metric,
  network_in: Metric,
  network_out: Metric,
  estimated_hourly_cost: Metric,
});
export type MlMetricPoint = z.infer<typeof MlMetricPoint>;

export const MlDetectRequest = z.strictObject({
  org_id: z.string(),
  points: z.array(MlMetricPoint),
  min_score: z.number().min(0).max(1),
});
export type MlDetectRequest = z.infer<typeof MlDetectRequest>;

export const MlAnomaly = z.object({
  resource_id: z.string(),
  anomaly_type: z.string(),
  anomaly_score: z.number(),
  contributing_factors: z.array(z.string()),
  latest_metrics: z.record(z.string(), z.number()),
  detectors: z.object({
    isolation_forest: z.number().nullable(),
    streaming: z.number().nullable(),
    baseline_z: z.number(),
  }),
});
export type MlAnomaly = z.infer<typeof MlAnomaly>;

export const MlDetectResponse = z.object({
  anomalies: z.array(MlAnomaly),
  model_info: z.object({
    resources_analyzed: z.number(),
    models_trained: z.number(),
    models_reused: z.number(),
    skipped: z.number(),
    duration_ms: z.number(),
  }),
});
export type MlDetectResponse = z.infer<typeof MlDetectResponse>;

export const MlForecastRequest = z.strictObject({
  series: z.array(z.strictObject({ ds: z.string(), y: Metric })),
  horizon: z.number().int().positive(),
  level: z.number().int().min(50).max(99),
});
export type MlForecastRequest = z.infer<typeof MlForecastRequest>;

export const MlForecastResponse = z.object({
  forecast: z.array(
    z.object({
      ds: z.iso.datetime({ offset: true }).transform((s) => new Date(s)),
      yhat: z.number(),
      yhat_lower: z.number(),
      yhat_upper: z.number(),
    }),
  ),
  method: z.string(),
});
export type MlForecastResponse = z.infer<typeof MlForecastResponse>;

export class MlServiceError extends Error {}

export interface MlClientOptions {
  url: string;
  /** Sent as a bearer token; the service requires it in production. */
  token?: string | null;
  timeoutMs: number;
  fetch?: typeof fetch;
}

export class MlClient {
  private readonly fetch: typeof fetch;
  constructor(private readonly opts: MlClientOptions) {
    this.fetch = opts.fetch ?? fetch;
  }

  detect(req: MlDetectRequest): Promise<MlDetectResponse> {
    return this.post("/v1/detect", req, MlDetectResponse);
  }

  forecast(req: MlForecastRequest): Promise<MlForecastResponse> {
    return this.post("/v1/forecast", req, MlForecastResponse);
  }

  private async post<T extends z.ZodType>(path: string, body: unknown, schema: T) {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.opts.token) headers.authorization = `Bearer ${this.opts.token}`;
    const res = await this.fetch(`${this.opts.url.replace(/\/$/, "")}${path}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.opts.timeoutMs),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new MlServiceError(
        `ML service ${path} returned ${res.status}: ${detail.slice(0, 200)}`,
      );
    }
    const parsed = schema.safeParse(await res.json());
    if (!parsed.success) {
      throw new MlServiceError(
        `ML service ${path} sent an unexpected response: ${parsed.error.message}`,
      );
    }
    return parsed.data as z.infer<T>;
  }
}

/** The client for a config, or null when no ML service is configured. */
export function mlClient(
  config: { mlServiceUrl: string | null; mlServiceToken: string | null; mlTimeoutMs: number },
  fetchImpl?: typeof fetch,
): MlClient | null {
  return config.mlServiceUrl
    ? new MlClient({
        url: config.mlServiceUrl,
        token: config.mlServiceToken,
        timeoutMs: config.mlTimeoutMs,
        fetch: fetchImpl,
      })
    : null;
}
