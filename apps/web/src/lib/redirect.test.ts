import { describe, expect, it } from "vitest";
import { safeRedirect } from "@/router";

describe("safeRedirect", () => {
  it("keeps same-origin paths", () => {
    expect(safeRedirect("/actions?tab=pending")).toBe("/actions?tab=pending");
  });

  it("falls back to the dashboard for anything that could leave the app", () => {
    for (const target of [
      undefined,
      "",
      "https://evil.example",
      "//evil.example",
      "javascript:alert(1)",
    ]) {
      expect(safeRedirect(target)).toBe("/");
    }
  });
});
