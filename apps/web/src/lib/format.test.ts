import { describe, expect, it } from "vitest";
import { count, duration, EMPTY, humanize, money, moneyRate, pct, percent } from "./format";

describe("format", () => {
  it("formats money, compacting large amounts", () => {
    expect(money(1234.5)).toBe("$1,234.50");
    expect(money(250_000)).toBe("$250K");
    expect(money(1500, { compact: true })).toBe("$1.5K");
  });

  it("gives hourly rates more precision below $1", () => {
    expect(moneyRate(0.0335)).toBe("$0.0335/hr");
    expect(moneyRate(12.5)).toBe("$12.50/hr");
  });

  it("renders missing or non-finite values as an em dash", () => {
    for (const fn of [money, moneyRate, count, percent, pct, duration]) {
      expect(fn(null)).toBe(EMPTY);
      expect(fn(undefined)).toBe(EMPTY);
      expect(fn(Number.NaN)).toBe(EMPTY);
    }
    expect(humanize(null)).toBe(EMPTY);
  });

  it("distinguishes ratios from percentages", () => {
    expect(percent(0.425)).toBe("43%");
    expect(percent(0.425, 1)).toBe("42.5%");
    expect(pct(42.5, 1)).toBe("42.5%");
  });

  it("scales durations to a readable unit", () => {
    expect(duration(45)).toBe("45s");
    expect(duration(12 * 60)).toBe("12m");
    expect(duration(3.2 * 3600)).toBe("3.2h");
    expect(duration(2.1 * 86_400)).toBe("2.1d");
  });

  it("humanizes enum values", () => {
    expect(humanize("pending_approval")).toBe("Pending approval");
    expect(humanize("CRITICAL_WASTE")).toBe("Critical waste");
    expect(humanize("anomalyScore")).toBe("Anomaly score");
    expect(humanize("cpuP95")).toBe("Cpu p95");
  });
});
