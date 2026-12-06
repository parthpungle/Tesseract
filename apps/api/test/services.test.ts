/**
 * The production composition (src/services.ts) in embedded mode: real timers,
 * no manual draining. Proves the API alone runs the whole loop without Redis.
 */
import { organizations } from "@cloudsnip/db";
import { createTestDb } from "@cloudsnip/db/testing";
import { afterAll, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config";
import { createServer } from "../src/services";
import { createUser } from "./helpers";

describe("createServer (WORKER_MODE=embedded)", async () => {
  const t = await createTestDb();
  const [org] = await t.db.insert(organizations).values({ name: "A", slug: "a" }).returning();
  const { token } = await createUser(t.db, "admin@a.test", [{ orgId: org!.id, role: "admin" }]);
  const headers = { authorization: `Bearer ${token}` };
  const { app } = await createServer({
    db: t.db,
    config: loadConfig({
      NODE_ENV: "test",
      API_DOCS: "false",
      ML_SERVICE_URL: "http://127.0.0.1:9",
    }),
    logger: false,
  });
  await app.ready();

  afterAll(async () => {
    await app.close();
    await t.close();
  });

  it("defaults to embedded without Redis and runs a full cycle on its own", async () => {
    const status = async () =>
      (
        await app.inject({
          url: "/api/dashboard/pipeline-status",
          headers,
        })
      ).json();
    // start() queued an immediate tick; wait for collect → detect → plan.
    for (let i = 0; i < 100 && (await status()).cyclesCompleted < 1; i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(await status()).toMatchObject({
      workerMode: "embedded",
      cyclesCompleted: 1,
      lastRunStatus: "success",
    });

    let pending: unknown[] = [];
    for (let i = 0; i < 100 && pending.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 100));
      pending = (
        await app.inject({
          url: "/api/actions?status=pending_approval",
          headers,
        })
      ).json().data;
    }
    // No policy → the default one: nothing destructive ran unattended.
    expect(pending.length).toBeGreaterThanOrEqual(2);
  }, 20_000);
});
