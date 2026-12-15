/**
 * Phase 4: sign-in, organizations, roles, invites and API keys.
 */
import { actionEvents, actions, users } from "@tesseract/db";
import { eq } from "drizzle-orm";
import Fastify from "fastify";
import { SignJWT } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Authenticator } from "../src/auth/authenticator";
import { DEV_AUDIENCE, DEV_ISSUER } from "../src/auth/tokens";
import { authPlugin } from "../src/plugins/auth";
import { setup, testConfig, tokenFor } from "./helpers";

let t: Awaited<ReturnType<typeof setup>>;

beforeAll(async () => {
  t = await setup();
}, 60_000);
afterAll(async () => {
  await t?.close();
});

async function call(
  token: string | null,
  method: "GET" | "POST" | "PATCH" | "DELETE",
  url: string,
  body?: unknown,
  org?: string,
) {
  const res = await t.app.inject({
    method,
    url,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(org ? { "x-org-id": org } : {}),
    },
    ...(body === undefined ? {} : { payload: body as object }),
  });
  return { status: res.statusCode, body: res.body ? res.json() : null };
}

describe("sign-in", () => {
  it("lets CORS preflights through without a token", async () => {
    const res = await t.app.inject({
      method: "OPTIONS",
      url: "/api/actions/x/approve",
      headers: {
        origin: "http://localhost:5173",
        "access-control-request-method": "POST",
        "access-control-request-headers": "authorization,x-org-id,content-type",
      },
    });
    expect(res.statusCode).toBe(204);
    expect(res.headers["access-control-allow-origin"]).toBe("http://localhost:5173");
  });

  it("issues dev tokens and provisions the user on first request", async () => {
    const res = await call(null, "POST", "/auth/dev/token", {
      email: "New.Person@Example.com",
      name: "New Person",
    });
    expect(res.status).toBe(200);
    const me = await call(res.body.token, "GET", "/api/me");
    expect(me).toMatchObject({
      status: 200,
      body: { user: { email: "new.person@example.com", name: "New Person" }, organizations: [] },
    });
    // No organization yet: org-scoped endpoints explain what to do.
    const noOrg = await call(res.body.token, "GET", "/api/resources");
    expect(noOrg.status).toBe(403);
    expect(noOrg.body.message).toMatch(/POST \/api\/orgs/);
  });

  it("rejects expired, tampered and foreign tokens", async () => {
    const secret = new TextEncoder().encode(testConfig().DEV_AUTH_SECRET);
    const expired = await new SignJWT({ email: "x@test.dev" })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject("dev|x@test.dev")
      .setIssuer(DEV_ISSUER)
      .setAudience(DEV_AUDIENCE)
      .setExpirationTime(Math.floor(Date.now() / 1000) - 60)
      .sign(secret);
    expect((await call(expired, "GET", "/api/me")).body.message).toBe("Token expired");

    const forged = await new SignJWT({ email: "x@test.dev" })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject("dev|x@test.dev")
      .setIssuer(DEV_ISSUER)
      .setAudience(DEV_AUDIENCE)
      .setExpirationTime("1h")
      .sign(new TextEncoder().encode("a-different-secret-that-is-long-enough!!"));
    expect((await call(forged, "GET", "/api/me")).status).toBe(401);

    const tampered = `${t.users.viewer.token.slice(0, -4)}AAAA`;
    expect((await call(tampered, "GET", "/api/me")).status).toBe(401);
  });

  it("links a pre-existing user (e.g. migrated) by verified email", async () => {
    const [pre] = await t.db
      .insert(users)
      .values({ email: "legacy@test.dev", name: "Legacy" })
      .returning();
    const me = await call(await tokenFor("LEGACY@test.dev"), "GET", "/api/me");
    expect(me.body.user).toMatchObject({ id: pre!.id, name: "Legacy" });
  });

  it("creates organizations with the creator as admin", async () => {
    const token = await tokenFor("founder@test.dev");
    const created = await call(token, "POST", "/api/orgs", { name: "Acme Corp" });
    expect(created).toMatchObject({ status: 201, body: { slug: "acme-corp", role: "admin" } });
    const again = await call(token, "POST", "/api/orgs", { name: "Acme Corp" });
    expect(again.body.slug).toMatch(/^acme-corp-[0-9a-f]{6}$/);
    expect((await call(token, "POST", "/api/orgs", { name: "X", slug: "acme-corp" })).status).toBe(
      409,
    );

    const me = await call(token, "GET", "/api/me");
    expect(me.body.organizations).toHaveLength(2);
    const org = await call(token, "GET", "/api/org", undefined, created.body.id);
    expect(org.body).toMatchObject({ name: "Acme Corp", role: "admin" });
  });
});

describe("roles", () => {
  const pending = () => `/api/actions/${t.action.pendingStop.id}`;

  it("lets viewers read and run what-if maths, nothing else", async () => {
    const v = t.users.viewer.token;
    expect((await call(v, "GET", "/api/actions")).status).toBe(200);
    expect((await call(v, "GET", "/api/org/members")).status).toBe(200);
    const whatIf = await call(v, "POST", "/api/costs/what-if", {
      resourceId: t.res.idleVm.id,
      machineType: "e2-small",
    });
    expect(whatIf.status).not.toBe(403);

    const approve = await call(v, "POST", `${pending()}/approve`, {});
    expect(approve).toMatchObject({
      status: 403,
      body: { message: "This needs the approver role (you are viewer)" },
    });
    expect(
      (await call(v, "PATCH", `/api/anomalies/${t.anomaly.idle.id}/feedback`, { feedback: null }))
        .status,
    ).toBe(403);
    expect((await call(v, "POST", "/api/dashboard/trigger-scan")).status).toBe(403);
    expect((await call(v, "GET", "/api/org/invites")).status).toBe(403);
    expect((await call(v, "GET", "/api/org/api-keys")).status).toBe(403);
  });

  it("lets approvers decide but not administer", async () => {
    const a = t.users.approver.token;
    const budget = { name: "B", resourceType: null, monthlyLimit: 10 };
    expect((await call(a, "POST", "/api/budgets", budget)).status).toBe(403);
    expect((await call(a, "POST", "/api/simulation/auto")).status).toBe(403);
    expect((await call(a, "POST", "/api/org/invites", { email: "z@test.dev" })).status).toBe(403);
    // 503 = allowed, but this test app runs no worker.
    expect((await call(a, "POST", "/api/dashboard/trigger-scan")).status).toBe(503);

    const rejected = await call(a, "POST", `${pending()}/reject`, { note: "not now" });
    expect(rejected).toMatchObject({
      status: 200,
      body: { status: "rejected", decidedBy: t.users.approver.id },
    });
  });

  it("documents the required role in OpenAPI", async () => {
    const spec = t.app.swagger() as {
      paths: Record<string, Record<string, { description?: string; security?: unknown }>>;
    };
    expect(spec.paths["/api/actions/{id}/approve"]!.post!.description).toMatch(
      /Requires the `approver` role/,
    );
    expect(spec.paths["/api/budgets"]!.post!.description).toMatch(/Requires the `admin` role/);
    expect(spec.paths["/api/me"]!.get!.security).toEqual([{ bearerAuth: [] }]);
  });

  it("refuses to start when a mutating route forgets its permission", async () => {
    const app = Fastify();
    await app.register(authPlugin, {
      db: t.db,
      authenticator: new Authenticator(t.db, async () => {
        throw new Error("unused");
      }),
    });
    expect(() => app.post("/api/oops", async () => ({}))).toThrow(
      /POST \/api\/oops needs config.permission/,
    );
    await app.close();
  });
});

describe("members", () => {
  it("changes roles, protects the last admin, and removes members", async () => {
    const token = await tokenFor("boss@test.dev");
    const org = (await call(token, "POST", "/api/orgs", { name: "Members Inc" })).body.id;
    const boss = (await call(token, "GET", "/api/me")).body.user.id;

    // Sole admin can't step down or leave.
    expect(
      (await call(token, "PATCH", `/api/org/members/${boss}`, { role: "viewer" }, org)).status,
    ).toBe(409);
    expect((await call(token, "POST", "/api/org/leave", undefined, org)).status).toBe(409);

    // Bring in a second person through an invite.
    const inv = await call(token, "POST", "/api/org/invites", { email: "Helper@test.dev" }, org);
    const helperToken = await tokenFor("helper@test.dev");
    const joined = await call(helperToken, "POST", "/api/invites/accept", {
      token: inv.body.token,
    });
    const helper = (await call(helperToken, "GET", "/api/me")).body.user.id;
    expect(joined.body).toMatchObject({ id: org, role: "viewer" });

    const promoted = await call(
      token,
      "PATCH",
      `/api/org/members/${helper}`,
      { role: "admin" },
      org,
    );
    expect(promoted.body).toMatchObject({ role: "admin", email: "helper@test.dev" });
    // Now the original admin may step down.
    expect(
      (await call(token, "PATCH", `/api/org/members/${boss}`, { role: "approver" }, org)).status,
    ).toBe(200);
    expect((await call(token, "GET", "/api/org", undefined, org)).body.role).toBe("approver");

    const members = await call(helperToken, "GET", "/api/org/members", undefined, org);
    expect(members.body.data.map((m: { email: string }) => m.email)).toEqual([
      "boss@test.dev",
      "helper@test.dev",
    ]);
    expect(
      (await call(helperToken, "DELETE", `/api/org/members/${boss}`, undefined, org)).status,
    ).toBe(204);
    expect((await call(token, "GET", "/api/org", undefined, org)).status).toBe(403);
  });
});

describe("invites", () => {
  it("can only be accepted once, by the invited email, before expiry or revocation", async () => {
    const admin = t.users.owner.token;
    const inv = await call(
      admin,
      "POST",
      "/api/org/invites",
      {
        email: "new.hire@test.dev",
        role: "approver",
      },
      t.orgA,
    );
    expect(inv.status).toBe(201);
    expect(inv.body.invite).toMatchObject({ status: "pending", role: "approver" });
    expect(inv.body.acceptUrl).toBe(`http://localhost:5173/invite#token=${inv.body.token}`);

    const intruder = await tokenFor("someone.else@test.dev");
    expect(
      (await call(intruder, "POST", "/api/invites/accept", { token: inv.body.token })).status,
    ).toBe(403);

    const hire = await tokenFor("new.hire@test.dev");
    const ok = await call(hire, "POST", "/api/invites/accept", { token: inv.body.token });
    expect(ok).toMatchObject({ status: 200, body: { id: t.orgA, role: "approver" } });
    expect(
      (await call(hire, "POST", "/api/invites/accept", { token: inv.body.token })).status,
    ).toBe(409);

    // Already a member: no new invite.
    expect(
      (await call(admin, "POST", "/api/org/invites", { email: "new.hire@test.dev" }, t.orgA))
        .status,
    ).toBe(409);

    // Re-inviting replaces the pending invite; revoked tokens stop working.
    const first = await call(admin, "POST", "/api/org/invites", { email: "late@test.dev" }, t.orgA);
    const second = await call(
      admin,
      "POST",
      "/api/org/invites",
      { email: "late@test.dev" },
      t.orgA,
    );
    const list = await call(admin, "GET", "/api/org/invites", undefined, t.orgA);
    const status = (id: string) => list.body.data.find((i: { id: string }) => i.id === id)?.status;
    expect(status(first.body.invite.id)).toBe("revoked");
    expect(status(second.body.invite.id)).toBe("pending");
    expect(
      (await call(admin, "DELETE", `/api/org/invites/${second.body.invite.id}`, undefined, t.orgA))
        .status,
    ).toBe(204);
    const late = await tokenFor("late@test.dev");
    expect(
      (await call(late, "POST", "/api/invites/accept", { token: second.body.token })).status,
    ).toBe(404);
  });
});

describe("API keys", () => {
  it("authenticate as their organization with their role, and can be revoked", async () => {
    const admin = t.users.owner.token;
    const created = await call(
      admin,
      "POST",
      "/api/org/api-keys",
      {
        name: "CI",
        role: "approver",
      },
      t.orgA,
    );
    expect(created.status).toBe(201);
    const { key, apiKey } = created.body;
    expect(key).toMatch(/^csk_[0-9a-f]{12}_[A-Za-z0-9_-]{43}$/);
    expect(key.startsWith(apiKey.prefix)).toBe(true);

    // Works without x-org-id; can't be pointed at another org.
    expect((await call(key, "GET", "/api/resources")).body.total).toBe(4);
    expect((await call(key, "GET", "/api/resources", undefined, t.orgB)).status).toBe(403);

    // Acts with its role, and the audit trail names the key.
    const [action] = await t.db
      .insert(actions)
      .values({
        orgId: t.orgA,
        resourceId: t.res.idleVm.id,
        actionType: "stop_instance",
        status: "pending_approval",
        reversible: true,
      })
      .returning();
    const approved = await call(key, "POST", `/api/actions/${action!.id}/approve`, {});
    expect(approved.body).toMatchObject({ status: "approved", decidedBy: null });
    const [event] = await t.db
      .select()
      .from(actionEvents)
      .where(eq(actionEvents.actionId, action!.id));
    expect(event).toMatchObject({ actorType: "api_key", actorApiKeyId: apiKey.id });
    expect(
      (await call(key, "POST", "/api/budgets", { name: "B", resourceType: null, monthlyLimit: 1 }))
        .status,
    ).toBe(403);

    // Revocation is immediate.
    expect(
      (await call(admin, "DELETE", `/api/org/api-keys/${apiKey.id}`, undefined, t.orgA)).status,
    ).toBe(204);
    const revoked = await call(key, "GET", "/api/resources");
    expect(revoked).toMatchObject({ status: 401, body: { message: "API key revoked" } });
  });

  it("never manage access, even with the admin role", async () => {
    const admin = t.users.owner.token;
    const { key } = (
      await call(admin, "POST", "/api/org/api-keys", { name: "ops", role: "admin" }, t.orgA)
    ).body;
    expect(
      (await call(key, "POST", "/api/budgets", { name: "ok", resourceType: null, monthlyLimit: 5 }))
        .status,
    ).toBe(201);
    const invite = await call(key, "POST", "/api/org/invites", { email: "evil@test.dev" });
    expect(invite).toMatchObject({
      status: 403,
      body: {
        message:
          "API keys can't change members, invites, API keys, integrations or organization settings",
      },
    });
    expect((await call(key, "POST", "/api/org/api-keys", { name: "child" })).status).toBe(403);
    expect((await call(key, "GET", "/api/org/api-keys")).status).toBe(403);
    expect((await call(key, "GET", "/api/me")).status).toBe(403);
    expect((await call(key, "POST", "/api/org/leave")).status).toBe(403);
  });

  it("rejects malformed and unknown keys", async () => {
    expect((await call("csk_nothex", "GET", "/api/resources")).status).toBe(401);
    const unknown = `csk_${"a".repeat(12)}_${"b".repeat(43)}`;
    expect((await call(unknown, "GET", "/api/resources")).body.message).toBe("Invalid API key");
  });
});
