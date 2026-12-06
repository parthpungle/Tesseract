import { describe, expect, it } from "vitest";
import { buildComplianceReport, type ComplianceResource } from "./compliance";
import { evaluateResource } from "./decision-engine";
import { generateForecast } from "./forecaster";
import { basicRecommendations } from "./rightsizing";
import { estimateWhatIf } from "./what-if";

const res = (over: Partial<ComplianceResource>): ComplianceResource => ({
  externalId: "r",
  name: "r",
  resourceType: "compute",
  status: "RUNNING",
  region: "us-central1",
  hourlyCost: 0.1,
  tags: { env: "dev", team: "core" },
  metadata: {},
  ...over,
});

describe("estimateWhatIf", () => {
  it("prices a machine-type downgrade", () => {
    const r = estimateWhatIf(
      {
        changeType: "machine_type",
        currentValue: "e2-standard-4",
        newValue: "e2-medium",
        unitCount: 2,
      },
      null,
    );
    expect(r.currentCostHourly).toBeCloseTo(0.2684, 6);
    expect(r.projectedCostHourly).toBeCloseTo(0.0608, 6);
    expect(r.savingsMonthly).toBeCloseTo((0.2684 - 0.0608) * 730, 2);
    expect(r.percentChange).toBeLessThan(0);
    expect(r.label).toBe("2× e2-standard-4 → e2-medium");
  });

  it("uses resource metadata for disk changes", () => {
    const r = estimateWhatIf(
      { changeType: "disk_type", newValue: "pd-ssd" },
      {
        name: "d",
        resourceType: "disk",
        hourlyCost: 0,
        metadata: { sizeGb: 100, diskType: "pd-standard" },
      },
    );
    expect(r.currentCostMonthly).toBeCloseTo(4, 2);
    expect(r.projectedCostMonthly).toBeCloseTo(17, 2);
  });
});

describe("buildComplianceReport", () => {
  it("flags missing labels, orphan disks, public buckets and bad regions", () => {
    const report = buildComplianceReport(
      [
        res({ externalId: "ok" }),
        res({ externalId: "nolabel", tags: { env: "dev" } }),
        res({
          externalId: "legacy-labels",
          tags: {},
          metadata: { labels: { env: "x", team: "y" } },
        }),
        res({ externalId: "disk", resourceType: "disk", status: "unattached" }),
        res({
          externalId: "bucket",
          resourceType: "gcs",
          metadata: { publicAccessPrevention: "inherited" },
        }),
        res({ externalId: "far", region: "asia-south1" }),
      ],
      [],
      [
        {
          anomalyType: "idle_instance",
          resourceExternalId: "projects/p/vm-9",
          resourceType: "compute",
        },
      ],
    );
    expect(report.riskItems.map((r) => r.type)).toEqual([
      "public_bucket",
      "orphan_disk",
      "idle_not_stopped",
      "untagged_resource",
      "unapproved_region",
    ]);
    expect(report.riskItems[2]?.resourceName).toBe("vm-9");
    expect(report.summary.compliantResources).toBe(2);
    expect(report.complianceScore).toBe(100 - 5 * 5 - 10);
  });
});

describe("basicRecommendations", () => {
  it("rightsizes low-CPU VMs and deletes unattached disks, sorted by savings", () => {
    const recs = basicRecommendations(
      [
        {
          externalId: "vm",
          name: "vm",
          hourlyCost: 0.19,
          machineType: "n1-standard-4",
          avgCpu: 3,
          maxCpu: 20,
          sampleCount: 50,
        },
        {
          externalId: "busy",
          name: "busy",
          hourlyCost: 0.19,
          machineType: "n1-standard-4",
          avgCpu: 60,
          maxCpu: 90,
          sampleCount: 50,
        },
      ],
      [{ externalId: "d", name: "d", hourlyCost: 0.001 }],
    );
    expect(recs.map((r) => r.resourceId)).toEqual(["vm", "d"]);
    expect(recs[0]?.confidence).toBe("high");
  });
});

describe("decision engine guardrails", () => {
  it("never stops a do-not-terminate resource", () => {
    const d = evaluateResource({
      resourceId: "x",
      resourceName: "x",
      classification: "CRITICAL_WASTE",
      costContribution: 0.9,
      efficiencyScore: 0.01,
      monthlyCost: 500,
      growthRate: 0,
      trend: "flat",
      workloadProfile: "idle",
      tags: { "do-not-terminate": "true" },
    });
    expect(d.action).not.toBe("STOP");
  });
});

describe("generateForecast", () => {
  it("projects a rising series upward", () => {
    const start = Date.UTC(2026, 0, 1);
    const series = Array.from({ length: 48 }, (_, i) => ({
      ds: new Date(start + i * 3_600_000),
      y: 1 + i * 0.1,
    }));
    const f = generateForecast(series, 24);
    expect(f.forecast).toHaveLength(24);
    expect(f.forecast[23]!.yhat).toBeGreaterThan(series[47]!.y);
  });
});
