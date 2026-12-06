import { describe, expect, it } from "vitest";
import { InMemoryQueue, type JobHandlers } from "./queue";

const noop = async () => undefined;
const handlers = (over: Partial<JobHandlers>): JobHandlers =>
  ({
    tick: noop,
    scan: noop,
    collect: noop,
    detect: noop,
    plan: noop,
    execute: noop,
    rollback: noop,
    "expire-action": noop,
    budgets: noop,
    intelligence: noop,
    simulate: noop,
    "simulate-tick": noop,
    prune: noop,
    ...over,
  }) as JobHandlers;

const until = async (cond: () => boolean) => {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
};

describe("InMemoryQueue (autoRun)", () => {
  it("dedupes by jobId, retries with backoff, and runs delayed jobs", async () => {
    const q = new InMemoryQueue();
    const seen: string[] = [];
    let failures = 0;
    q.process(
      handlers({
        detect: async ({ orgId }) => {
          seen.push(orgId);
        },
        plan: async () => {
          if (++failures < 3) throw new Error("flaky");
        },
      }),
    );
    await q.add("detect", { orgId: "a" }, { jobId: "d1" });
    await q.add("detect", { orgId: "dup" }, { jobId: "d1" });
    await q.add("detect", { orgId: "later" }, { delayMs: 30 });
    await q.add("plan", { orgId: "a" }, { backoffMs: 1 });
    await until(() => seen.length === 2 && q.history.some((h) => h.name === "plan"));
    expect(seen).toEqual(["a", "later"]);
    expect(failures).toBe(3);
    expect(q.history.find((h) => h.name === "plan")).toMatchObject({ ok: true });
    await q.close();
  });
});
