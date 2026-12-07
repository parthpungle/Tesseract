import type { CloudMode } from "@tesseract/cloud";
import { DEFAULT_THRESHOLDS, type DetectionThresholds } from "@tesseract/intelligence";
import { z } from "zod";

export interface PipelineConfig {
  /** demo: every account uses the credential-free demo adapter. */
  cloudMode: CloudMode;
  /** In demo mode, give organizations without a cloud account a demo one. */
  seedDemoAccounts: boolean;
  /** ML service base URL; null = rule layer only. */
  mlServiceUrl: string | null;
  /** Bearer token for the ML service (its ML_SERVICE_TOKEN). */
  mlServiceToken: string | null;
  mlTimeoutMs: number;
  thresholds: DetectionThresholds;
  collectIntervalMs: number;
  /** First collection of an account backfills this much history. */
  backfillMs: number;
  /** How long detection looks back. */
  detectWindowMs: number;
  /** Pending approvals expire after this. */
  approvalTtlMs: number;
  /** Record what would happen without touching the cloud. */
  dryRun: boolean;
  maxFunctionInstances: number;
  metricsRetentionDays: number;
  /** null = no automatic simulations. */
  simulationIntervalMs: number | null;
}

const ms = (minutes: number) => minutes * 60_000;

export const DEFAULT_PIPELINE_CONFIG: PipelineConfig = {
  cloudMode: "demo",
  seedDemoAccounts: true,
  mlServiceUrl: null,
  mlServiceToken: null,
  mlTimeoutMs: 10_000,
  thresholds: DEFAULT_THRESHOLDS,
  collectIntervalMs: ms(5),
  backfillMs: ms(120),
  detectWindowMs: ms(120),
  approvalTtlMs: ms(24 * 60),
  dryRun: false,
  maxFunctionInstances: 5,
  metricsRetentionDays: 30,
  simulationIntervalMs: null,
};

/** Env vars shared by the API (embedded worker) and apps/worker. */
export const PipelineEnv = z.object({
  CLOUD_MODE: z.enum(["demo", "live"]).default("demo"),
  DEMO_SEED_ACCOUNTS: z.stringbool().default(true),
  ML_SERVICE_URL: z.url().optional(),
  ML_SERVICE_TOKEN: z.string().min(1).optional(),
  COLLECT_INTERVAL_SECONDS: z.coerce.number().int().min(30).default(300),
  APPROVAL_TTL_HOURS: z.coerce.number().positive().default(24),
  DRY_RUN: z.stringbool().default(false),
  MAX_FUNCTION_INSTANCES: z.coerce.number().int().positive().default(5),
  IDLE_CPU_THRESHOLD: z.coerce.number().positive().default(DEFAULT_THRESHOLDS.idleCpuPercent),
  IDLE_DURATION_MINUTES: z.coerce
    .number()
    .int()
    .positive()
    .default(DEFAULT_THRESHOLDS.idleDurationMinutes),
  FUNCTION_SPIKE_MULTIPLIER: z.coerce
    .number()
    .positive()
    .default(DEFAULT_THRESHOLDS.functionSpikeMultiplier),
  ANOMALY_SCORE_THRESHOLD: z.coerce
    .number()
    .min(0)
    .max(1)
    .default(DEFAULT_THRESHOLDS.anomalyScoreThreshold),
  METRICS_RETENTION_DAYS: z.coerce.number().int().positive().default(30),
  /** 0 disables automatic simulations. */
  SIMULATION_INTERVAL_MINUTES: z.coerce.number().min(0).default(0),
});
export type PipelineEnv = z.infer<typeof PipelineEnv>;

export function pipelineConfigFromEnv(env: PipelineEnv): PipelineConfig {
  return {
    ...DEFAULT_PIPELINE_CONFIG,
    cloudMode: env.CLOUD_MODE,
    seedDemoAccounts: env.CLOUD_MODE === "demo" && env.DEMO_SEED_ACCOUNTS,
    mlServiceUrl: env.ML_SERVICE_URL ?? null,
    mlServiceToken: env.ML_SERVICE_TOKEN ?? null,
    collectIntervalMs: env.COLLECT_INTERVAL_SECONDS * 1000,
    approvalTtlMs: env.APPROVAL_TTL_HOURS * 3_600_000,
    dryRun: env.DRY_RUN,
    maxFunctionInstances: env.MAX_FUNCTION_INSTANCES,
    metricsRetentionDays: env.METRICS_RETENTION_DAYS,
    simulationIntervalMs:
      env.SIMULATION_INTERVAL_MINUTES > 0 ? ms(env.SIMULATION_INTERVAL_MINUTES) : null,
    thresholds: {
      ...DEFAULT_THRESHOLDS,
      idleCpuPercent: env.IDLE_CPU_THRESHOLD,
      idleDurationMinutes: env.IDLE_DURATION_MINUTES,
      functionSpikeMultiplier: env.FUNCTION_SPIKE_MULTIPLIER,
      anomalyScoreThreshold: env.ANOMALY_SCORE_THRESHOLD,
    },
  };
}
