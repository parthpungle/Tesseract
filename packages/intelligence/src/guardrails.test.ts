import { describe, expect, it } from "vitest";
import {
  type Detection,
  detectRuleAnomalies,
  type MetricPoint,
  mergeDetections,
  REMEDIATION,
  severityFor,
} from "./detection";
import {
  DEFAULT_POLICY,
  effectivePolicy,
  evaluateGuardrails,
  type GuardrailInput,
  type GuardrailPolicy,
} from "./guardrails";

const permissive: GuardrailPolicy = {
  name: "permissive",
  enabled: true,
  protectedTags: {},
  autoApproveActions: ["stop_instance", "cap_instances", "delete_disk", "label_resource"],
  minAutoConfidence: 0.5,
};

const input = (over: Partial<GuardrailInput> = {}): GuardrailInput => ({
  actionType: "stop_instance",
  resource: { resourceType: "compute", status: "RUNNING", tags: { env: "dev" } },
  confidence: 0.95,
  policies: [permissive],
  ...over,
});

describe("evaluateGuardrails", () => {
  it("auto-executes a reversible, allowed, confident action on a dev resource", () => {
    const d = evaluateGuardrails(input());
    expect(d.verdict).toBe("auto");
    expect(d.checks).toEqual([]);
    expect(d.reversible).toBe(true);
  });

  it("never auto-actions env=prod, even with a permissive policy", () => {
    const d = evaluateGuardrails(
      input({ resource: { resourceType: "compute", status: "RUNNING", tags: { env: "Prod" } } }),
    );
    expect(d.verdict).toBe("approval");
    expect(d.checks).toContain("production");
  });

  it("blocks disruptive actions on do-not-terminate resources", () => {
    const d = evaluateGuardrails(
      input({
        resource: {
          resourceType: "compute",
          status: "RUNNING",
          tags: { "do-not-terminate": "true" },
        },
      }),
    );
    expect(d.verdict).toBe("block");
    expect(d.checks).toEqual(["hard_protected"]);
  });

  it("lets a label on a do-not-terminate resource through only with approval", () => {
    const d = evaluateGuardrails(
      input({
        actionType: "label_resource",
        resource: {
          resourceType: "compute",
          status: "RUNNING",
          tags: { "do-not-terminate": "TRUE" },
        },
      }),
    );
    expect(d.verdict).toBe("approval");
    expect(d.checks).toContain("hard_protected");
  });

  it("always asks before deleting a disk, and requires a snapshot", () => {
    const d = evaluateGuardrails(
      input({
        actionType: "delete_disk",
        resource: { resourceType: "disk", status: "unattached", tags: {} },
        confidence: 1,
      }),
    );
    expect(d.verdict).toBe("approval");
    expect(d.checks).toEqual(["irreversible"]);
    expect(d.requiresSnapshot).toBe(true);
    expect(d.reversible).toBe(false);
  });

  it("does not stop a growing service unattended", () => {
    const d = evaluateGuardrails(
      input({
        resource: { resourceType: "compute", status: "RUNNING", tags: {}, growthRatePctPerDay: 8 },
      }),
    );
    expect(d.verdict).toBe("approval");
    expect(d.checks).toContain("growing_service");
  });

  it("asks again after a recent rollback of the same action", () => {
    const now = new Date("2026-06-10T00:00:00Z");
    const recent = evaluateGuardrails(
      input({ now, lastRolledBackAt: new Date("2026-06-08T00:00:00Z") }),
    );
    expect(recent.checks).toEqual(["recently_rolled_back"]);
    const old = evaluateGuardrails(
      input({ now, lastRolledBackAt: new Date("2026-05-01T00:00:00Z") }),
    );
    expect(old.verdict).toBe("auto");
  });

  it("asks when confidence is below the policy threshold", () => {
    const d = evaluateGuardrails(input({ confidence: 0.4 }));
    expect(d.verdict).toBe("approval");
    expect(d.checks).toEqual(["low_confidence"]);
  });

  it("blocks type mismatches and no-op actions", () => {
    expect(
      evaluateGuardrails(
        input({ resource: { resourceType: "disk", status: "unattached", tags: {} } }),
      ).checks,
    ).toEqual(["resource_type_mismatch"]);
    expect(
      evaluateGuardrails(
        input({ resource: { resourceType: "compute", status: "TERMINATED", tags: {} } }),
      ).verdict,
    ).toBe("block");
  });

  it("falls back to the built-in default policy (labels only)", () => {
    expect(evaluateGuardrails(input({ policies: [] })).checks).toEqual(["not_auto_approved"]);
    expect(evaluateGuardrails(input({ policies: [], actionType: "label_resource" })).verdict).toBe(
      "auto",
    );
  });

  it("combines policies strictly", () => {
    const p = effectivePolicy([
      permissive,
      { ...DEFAULT_POLICY, name: "strict", autoApproveActions: ["label_resource"] },
      { ...permissive, name: "off", enabled: false, minAutoConfidence: 0.99 },
    ]);
    expect(p.autoApproveActions).toEqual(["label_resource"]);
    expect(p.minAutoConfidence).toBe(0.9);
    expect(p.protectedTags).toMatchObject({ env: "production" });
  });
});

const NOW = new Date("2026-06-01T12:00:00Z");
const series = (n: number, f: (i: number) => Partial<MetricPoint>): MetricPoint[] =>
  Array.from({ length: n }, (_, i) => ({
    time: new Date(NOW.getTime() - (n - 1 - i) * 5 * 60_000),
    ...f(i),
  }));

describe("detectRuleAnomalies", () => {
  it("flags a running VM idle for the whole window", () => {
    const [d] = detectRuleAnomalies(
      {
        resourceId: "vm",
        resourceType: "compute",
        status: "RUNNING",
        hourlyCost: 0.19,
        points: series(24, () => ({ cpu: 1.2 })),
      },
      NOW,
    );
    expect(d?.anomalyType).toBe("idle_instance");
    expect(d!.score).toBeGreaterThan(0.85);
    expect(severityFor("idle_instance", d!.score)).toBe("high");
  });

  it("ignores a busy VM and too-short idle windows", () => {
    const busy = detectRuleAnomalies(
      {
        resourceId: "vm",
        resourceType: "compute",
        status: "RUNNING",
        hourlyCost: 0.19,
        points: series(24, (i) => ({ cpu: 40 + (i % 3) })),
      },
      NOW,
    );
    expect(busy).toEqual([]);
    const short = detectRuleAnomalies(
      {
        resourceId: "vm",
        resourceType: "compute",
        status: "RUNNING",
        hourlyCost: 0.19,
        points: series(3, () => ({ cpu: 1 })),
      },
      NOW,
    );
    expect(short).toEqual([]);
  });

  it("flags a runaway function against its baseline median", () => {
    const [d] = detectRuleAnomalies(
      {
        resourceId: "fn",
        resourceType: "cloud_function",
        status: "ACTIVE",
        hourlyCost: 0,
        points: series(24, (i) => ({ invocations: i >= 18 ? 3000 : 90 + (i % 4) })),
      },
      NOW,
    );
    expect(d?.anomalyType).toBe("runaway_function");
    expect(REMEDIATION.runaway_function).toBe("cap_instances");
  });

  it("flags cost spikes but not noise", () => {
    const spiky = detectRuleAnomalies(
      {
        resourceId: "vm",
        resourceType: "compute",
        status: "RUNNING",
        hourlyCost: 0.2,
        points: series(24, (i) => ({ cpu: 50, cost: i >= 18 ? 0.9 : 0.2 + (i % 2) * 0.01 })),
      },
      NOW,
    );
    expect(spiky.map((d) => d.anomalyType)).toEqual(["cost_spike"]);
    const noisy = detectRuleAnomalies(
      {
        resourceId: "vm",
        resourceType: "compute",
        status: "RUNNING",
        hourlyCost: 0.2,
        points: series(24, (i) => ({ cpu: 50, cost: 0.2 + (i % 3) * 0.02 })),
      },
      NOW,
    );
    expect(noisy).toEqual([]);
  });

  it("flags unattached disks", () => {
    const [d] = detectRuleAnomalies(
      { resourceId: "d", resourceType: "disk", status: "unattached", hourlyCost: 0.01, points: [] },
      NOW,
    );
    expect(d?.anomalyType).toBe("unused_volume");
  });
});

describe("mergeDetections", () => {
  it("keeps one detection per resource and type", () => {
    const base: Detection = {
      resourceId: "vm",
      anomalyType: "idle_instance",
      score: 0.7,
      contributingFactors: ["a"],
      latestMetrics: {},
      observedAt: new Date(2),
      source: "rules",
    };
    const merged = mergeDetections(
      [base],
      [{ ...base, score: 0.8, contributingFactors: ["b"], observedAt: new Date(1), source: "ml" }],
    );
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({
      score: 0.8,
      source: "ml+rules",
      contributingFactors: ["a", "b"],
      observedAt: new Date(1),
    });
  });
});
