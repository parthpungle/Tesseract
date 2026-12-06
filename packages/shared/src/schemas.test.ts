import { describe, expect, it } from "vitest";
import { ActionType, REVERSIBLE_ACTIONS } from "./enums";
import { BudgetInput, Policy } from "./schemas";

describe("BudgetInput", () => {
  it("applies default thresholds", () => {
    const b = BudgetInput.parse({ name: "Compute", resourceType: "compute", monthlyLimit: 500 });
    expect(b.alertThresholds).toEqual([50, 80, 100]);
  });

  it("rejects non-positive limits and duplicate thresholds", () => {
    expect(BudgetInput.safeParse({ name: "x", resourceType: null, monthlyLimit: 0 }).success).toBe(
      false,
    );
    expect(
      BudgetInput.safeParse({
        name: "x",
        resourceType: null,
        monthlyLimit: 10,
        alertThresholds: [80, 80],
      }).success,
    ).toBe(false);
  });
});

describe("REVERSIBLE_ACTIONS", () => {
  it("treats disk deletion as irreversible", () => {
    expect(REVERSIBLE_ACTIONS.has("delete_disk")).toBe(false);
    for (const a of ActionType.options.filter((a) => a !== "delete_disk")) {
      expect(REVERSIBLE_ACTIONS.has(a)).toBe(true);
    }
  });
});

describe("Policy", () => {
  it("bounds minAutoConfidence to 0..1", () => {
    const base = {
      id: "6f1c2a4e-8b1d-4c3a-9e2f-1a2b3c4d5e6f",
      orgId: "6f1c2a4e-8b1d-4c3a-9e2f-1a2b3c4d5e6f",
      name: "default",
      enabled: true,
      protectedTags: { "do-not-terminate": "true" },
      autoApproveActions: ["label_resource"],
      createdAt: new Date(),
    };
    expect(Policy.safeParse({ ...base, minAutoConfidence: 0.9 }).success).toBe(true);
    expect(Policy.safeParse({ ...base, minAutoConfidence: 1.5 }).success).toBe(false);
  });
});
