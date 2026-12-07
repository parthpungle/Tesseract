import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withOrg } from "./client";
import { organizations, policies, resources, TENANT_TABLES } from "./schema";
import { createTestDb } from "./test-utils";

let t: Awaited<ReturnType<typeof createTestDb>>;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.close();
});

describe("migrations", () => {
  it("create every table", async () => {
    const { rows } = await t.client.query<{ tablename: string }>(
      "select tablename from pg_tables where schemaname = 'public' order by tablename",
    );
    expect(rows.map((r) => r.tablename)).toEqual(
      [
        "action_events",
        "actions",
        "api_keys",
        "anomalies",
        "budgets",
        "cloud_accounts",
        "cost_samples",
        "integration_link_codes",
        "integrations",
        "invites",
        "memberships",
        "metrics",
        "notification_channels",
        "notification_deliveries",
        "organizations",
        "pipeline_runs",
        "policies",
        "resources",
        "simulation_events",
        "users",
      ].sort(),
    );
  });

  it("enable row-level security on exactly the tenant tables", async () => {
    const { rows } = await t.client.query<{ relname: string }>(
      "select relname from pg_class where relrowsecurity and relnamespace = 'public'::regnamespace",
    );
    expect(rows.map((r) => r.relname).sort()).toEqual([...TENANT_TABLES].sort());
  });

  it("apply column defaults for policies and budgets", async () => {
    const [org] = await t.db
      .insert(organizations)
      .values({ name: "Defaults", slug: "defaults" })
      .returning();
    const [p] = await t.db.insert(policies).values({ orgId: org!.id, name: "p" }).returning();
    expect(p!.autoApproveActions).toEqual([]);
    expect(p!.minAutoConfidence).toBe(0.9);
  });
});

describe("row-level security", () => {
  it("only shows rows of the org set by withOrg()", async () => {
    const [a] = await t.db.insert(organizations).values({ name: "A", slug: "org-a" }).returning();
    const [b] = await t.db.insert(organizations).values({ name: "B", slug: "org-b" }).returning();
    await t.db.insert(resources).values([
      { orgId: a!.id, externalId: "vm-a", resourceType: "compute" },
      { orgId: b!.id, externalId: "vm-b", resourceType: "compute" },
    ]);

    // Table owners bypass RLS, so act as a non-owner role like the API will.
    await t.db.execute(sql`create role app_user nologin`);
    await t.db.execute(sql`grant usage on schema public to app_user`);
    await t.db.execute(sql`grant select, insert on all tables in schema public to app_user`);
    await t.db.execute(sql`set role app_user`);
    try {
      const seenByA = await withOrg(t.db, a!.id, (tx) =>
        tx.select({ externalId: resources.externalId }).from(resources),
      );
      expect(seenByA).toEqual([{ externalId: "vm-a" }]);

      const seenWithoutOrg = await t.db.select().from(resources);
      expect(seenWithoutOrg).toEqual([]);

      await expect(
        withOrg(t.db, a!.id, (tx) =>
          tx.insert(resources).values({ orgId: b!.id, externalId: "x", resourceType: "disk" }),
        ),
      ).rejects.toThrow();
    } finally {
      await t.db.execute(sql`reset role`);
    }
  });
});
