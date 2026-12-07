import { describe, expect, it } from "vitest";
import { defineAbilityFor, minimumRole } from "./permissions";

describe("defineAbilityFor", () => {
  it("lets viewers read but not act", () => {
    const a = defineAbilityFor("viewer");
    expect(a.can("read", "Action")).toBe(true);
    expect(a.can("read", "Member")).toBe(true);
    expect(a.can("decide", "Action")).toBe(false);
    expect(a.can("update", "Anomaly")).toBe(false);
    expect(a.can("read", "Invite")).toBe(false);
    expect(a.can("read", "ApiKey")).toBe(false);
  });

  it("lets approvers decide, roll back, give feedback and scan, nothing more", () => {
    const a = defineAbilityFor("approver");
    expect(a.can("decide", "Action")).toBe(true);
    expect(a.can("rollback", "Action")).toBe(true);
    expect(a.can("update", "Anomaly")).toBe(true);
    expect(a.can("trigger", "Scan")).toBe(true);
    expect(a.can("create", "Budget")).toBe(false);
    expect(a.can("trigger", "Simulation")).toBe(false);
    expect(a.can("create", "Invite")).toBe(false);
  });

  it("gives admins everything", () => {
    const a = defineAbilityFor("admin");
    for (const s of [
      "Budget",
      "Simulation",
      "Member",
      "Invite",
      "ApiKey",
      "Organization",
    ] as const) {
      expect(a.can("create", s)).toBe(true);
      expect(a.can("delete", s)).toBe(true);
    }
    expect(a.can("read", "ApiKey")).toBe(true);
  });

  it("never lets an API key change who has access, even as admin", () => {
    const a = defineAbilityFor("admin", "api_key");
    expect(a.can("create", "Budget")).toBe(true);
    expect(a.can("decide", "Action")).toBe(true);
    expect(a.can("read", "Member")).toBe(true);
    for (const s of ["Member", "Invite", "ApiKey", "Organization"] as const) {
      expect(a.can("create", s)).toBe(false);
      expect(a.can("update", s)).toBe(false);
      expect(a.can("delete", s)).toBe(false);
    }
    expect(a.can("read", "ApiKey")).toBe(false);
  });

  it("keeps integrations (where data is sent) to admins, and away from API keys", () => {
    expect(defineAbilityFor("viewer").can("read", "Integration")).toBe(true);
    expect(defineAbilityFor("approver").can("create", "Integration")).toBe(false);
    expect(defineAbilityFor("admin").can("create", "Integration")).toBe(true);
    const key = defineAbilityFor("admin", "api_key");
    expect(key.can("read", "Integration")).toBe(true);
    expect(key.can("create", "Integration")).toBe(false);
    expect(key.can("delete", "Integration")).toBe(false);
  });
});

describe("minimumRole", () => {
  it("finds the lowest role holding a permission", () => {
    expect(minimumRole(["read", "Anomaly"])).toBe("viewer");
    expect(minimumRole(["decide", "Action"])).toBe("approver");
    expect(minimumRole(["create", "Budget"])).toBe("admin");
  });
});
