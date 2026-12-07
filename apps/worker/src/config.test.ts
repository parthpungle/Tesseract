import { pipelineConfigFromEnv } from "@tesseract/pipeline";
import { describe, expect, it } from "vitest";
import { loadConfig } from "./config";

describe("worker config", () => {
  it("requires Redis and a database", () => {
    expect(() => loadConfig({})).toThrow(/REDIS_URL/);
  });

  it("serves health on HEALTH_PORT, else on Cloud Run's PORT", () => {
    const base = { DATABASE_URL: "postgres://x", REDIS_URL: "redis://localhost:6379" };
    expect(loadConfig(base).HEALTH_PORT).toBeUndefined();
    expect(loadConfig({ ...base, PORT: "8080" }).HEALTH_PORT).toBe(8080);
    expect(loadConfig({ ...base, PORT: "8080", HEALTH_PORT: "9090" }).HEALTH_PORT).toBe(9090);
  });

  it("maps env to pipeline settings", () => {
    const env = loadConfig({
      DATABASE_URL: "postgres://x",
      REDIS_URL: "redis://localhost:6379",
      CLOUD_MODE: "live",
      COLLECT_INTERVAL_SECONDS: "120",
      SIMULATION_INTERVAL_MINUTES: "8",
      DRY_RUN: "true",
    });
    expect(pipelineConfigFromEnv(env)).toMatchObject({
      cloudMode: "live",
      seedDemoAccounts: false,
      collectIntervalMs: 120_000,
      simulationIntervalMs: 480_000,
      dryRun: true,
      mlServiceUrl: null,
    });
  });
});
