/**
 * Phase 6: Slack and Teams approvals, channels and invite emails, against
 * the real API + pipeline on PGlite, with Slack/Microsoft/Resend faked at
 * the fetch level.
 */
import { actionEvents, actions, apiKeys, integrations, notificationChannels } from "@tesseract/db";
import {
  createNotifyServices,
  type EmailMessage,
  NotifyEnv,
  type NotifyServices,
  slackSignature,
} from "@tesseract/notify";
import {
  createPipeline,
  DEFAULT_PIPELINE_CONFIG,
  InMemoryQueue,
  nullPublisher,
  pipelineClient,
} from "@tesseract/pipeline";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { generateApiKey } from "../src/auth/secrets";
import { setup } from "./helpers";

const SIGNING_SECRET = "test-signing-secret";
const SLACK_USERS: Record<string, string> = {
  U_APPROVER: "approver@test.dev",
  U_VIEWER: "viewer@test.dev",
  U_STRANGER: "stranger@elsewhere.dev",
};
const SERVICE_URL = "https://smba.trafficmanager.net/amer/";
const TEAMS_CHANNEL = "19:finops@thread.tacv2";

type Call = { url: string; method: string; body: string };
let calls: Call[];
let emails: EmailMessage[];

const fakeFetch: typeof fetch = async (input, init) => {
  const url = String(input);
  const body = typeof init?.body === "string" ? init.body : "";
  calls.push({ url, method: init?.method ?? "GET", body });
  const form = new URLSearchParams(body);
  if (url.startsWith("https://slack.com/api/")) {
    const method = url.slice("https://slack.com/api/".length);
    switch (method) {
      case "oauth.v2.access":
        return form.get("code") === "good"
          ? Response.json({
              ok: true,
              access_token: "xoxb-acme",
              bot_user_id: "UBOT",
              team: { id: "T1", name: "Acme Slack" },
            })
          : Response.json({ ok: false, error: "invalid_code" });
      case "users.info": {
        const email = SLACK_USERS[form.get("user") ?? ""];
        return Response.json({ ok: true, user: { profile: email ? { email } : {} } });
      }
      case "conversations.list":
        return Response.json({ ok: true, channels: [{ id: "C0FINOPS1", name: "finops" }] });
      default:
        return Response.json({ ok: true, ts: `${calls.length}.000`, channel: form.get("channel") });
    }
  }
  if (url.startsWith("https://hooks.slack.com/")) return new Response("ok");
  if (url.startsWith("https://login.microsoftonline.com/")) {
    return Response.json({ access_token: "bot-token", expires_in: 3600 });
  }
  if (url.startsWith(SERVICE_URL)) {
    if (url.includes("/members/")) {
      const id = decodeURIComponent(url.split("/members/")[1]!);
      return Response.json({
        email: id === "29:approver" ? "approver@test.dev" : "viewer@test.dev",
      });
    }
    return Response.json({ id: `act-${calls.length}` });
  }
  return new Response("unexpected", { status: 500 });
};

function notifyServices(): NotifyServices {
  const s = createNotifyServices(
    NotifyEnv.parse({
      SECRETS_KEY: Buffer.alloc(32, 5).toString("base64"),
      WEB_APP_URL: "https://app.example.com",
      PUBLIC_API_URL: "https://api.example.com",
      SLACK_CLIENT_ID: "client-id",
      SLACK_CLIENT_SECRET: "client-secret",
      SLACK_SIGNING_SECRET: SIGNING_SECRET,
      TEAMS_APP_ID: "teams-app",
      TEAMS_APP_PASSWORD: "teams-password",
    }),
    {
      production: false,
      log: () => {},
      fetch: fakeFetch,
      // Bot Framework JWT checks are covered in @tesseract/notify; here, a fixed token.
      verifyTeamsToken: async (auth) => {
        if (auth !== "Bearer from-microsoft") throw new Error("bad token");
      },
    },
  );
  return {
    ...s,
    email: {
      mode: "resend",
      async send(msg) {
        emails.push(msg);
        return { id: `em_${emails.length}` };
      },
    },
  };
}

let ctx: Awaited<ReturnType<typeof setup>>;
let queue: InMemoryQueue;

beforeAll(async () => {
  queue = new InMemoryQueue({ autoRun: false });
  const notify = notifyServices();
  ctx = await setup({ jobs: pipelineClient(queue), notify });
  await createPipeline({
    db: ctx.db,
    queue,
    publisher: nullPublisher,
    config: DEFAULT_PIPELINE_CONFIG,
    notify,
  }).start({ runNow: false });
});
afterAll(async () => {
  await queue.close();
  await ctx.close();
});
beforeEach(() => {
  calls = [];
  emails = [];
});

const api = async (
  method: "GET" | "POST" | "PATCH" | "DELETE",
  url: string,
  token: string,
  body?: object,
) => {
  const res = await ctx.app.inject({
    method,
    url,
    headers: { authorization: `Bearer ${token}`, "x-org-id": ctx.orgA },
    ...(body ? { payload: body } : {}),
  });
  return { status: res.statusCode, body: res.body ? res.json() : null };
};

function slackClick(opts: {
  user: string;
  actionId?: string;
  decision?: "approve" | "reject";
  team?: string;
  orgId?: string;
  secret?: string;
  timestamp?: number;
}) {
  const payload = {
    type: "block_actions",
    team: { id: opts.team ?? "T1" },
    user: { id: opts.user, name: opts.user.toLowerCase() },
    container: { message_ts: "100.000", channel_id: "C0FINOPS1" },
    response_url: "https://hooks.slack.com/actions/T1/1/xyz",
    actions: [
      {
        action_id: `tesseract_${opts.decision ?? "approve"}`,
        value: JSON.stringify({
          o: opts.orgId ?? ctx.orgA,
          a: opts.actionId ?? ctx.action.pendingStop.id,
        }),
      },
    ],
  };
  const raw = new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
  const ts = String(opts.timestamp ?? Math.floor(Date.now() / 1000));
  return ctx.app.inject({
    method: "POST",
    url: "/integrations/slack/interactions",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "x-slack-request-timestamp": ts,
      "x-slack-signature": slackSignature(opts.secret ?? SIGNING_SECRET, ts, raw),
    },
    payload: raw,
  });
}

const ephemeral = () =>
  calls
    .filter((c) => c.url.startsWith("https://hooks.slack.com/"))
    .map((c) => JSON.parse(c.body).text as string);

const statusOf = async (id: string) =>
  (await ctx.db.select({ status: actions.status }).from(actions).where(eq(actions.id, id)))[0]!
    .status;

async function resetPending(id: string) {
  await ctx.db
    .update(actions)
    .set({ status: "pending_approval", decidedAt: null, decidedBy: null })
    .where(eq(actions.id, id));
}

describe("integrations overview", () => {
  it("shows what the server supports to every member", async () => {
    const { status, body } = await api("GET", "/api/integrations", ctx.users.viewer.token);
    expect(status).toBe(200);
    expect(body).toMatchObject({
      slack: { available: true, reason: null },
      teams: { available: true },
      email: { available: true, mode: "resend" },
      integrations: [],
      channels: [],
    });
  });

  it("only lets admins (as people, not API keys) change integrations", async () => {
    const asApprover = await api(
      "POST",
      "/api/integrations/slack/install",
      ctx.users.approver.token,
    );
    expect(asApprover.status).toBe(403);
    const key = generateApiKey();
    await ctx.db.insert(apiKeys).values({
      orgId: ctx.orgA,
      name: "ci",
      prefix: key.prefix,
      secretHash: key.secretHash,
      role: "admin",
    });
    const asKey = await api("POST", "/api/integrations/channels", key.key, {
      kind: "email",
      target: "attacker@evil.test",
      events: ["anomaly"],
      minSeverity: "low",
    });
    expect(asKey.status).toBe(403);
    expect(asKey.body.message).toMatch(/integrations/);
  });
});

describe("Slack", () => {
  let state: string;

  it("connects a workspace through OAuth and stores the token encrypted", async () => {
    const start = await api("POST", "/api/integrations/slack/install", ctx.users.owner.token);
    expect(start.status).toBe(200);
    const url = new URL(start.body.url);
    expect(url.origin + url.pathname).toBe("https://slack.com/oauth/v2/authorize");
    expect(url.searchParams.get("redirect_uri")).toBe(
      "https://api.example.com/integrations/slack/oauth/callback",
    );
    expect(url.searchParams.get("scope")).toContain("users:read.email");
    state = url.searchParams.get("state")!;

    const tampered = await ctx.app.inject({
      method: "GET",
      url: `/integrations/slack/oauth/callback?code=good&state=${state.slice(0, -3)}abc`,
    });
    expect(tampered.headers.location).toBe(
      "https://app.example.com/settings?tab=integrations&slack=expired",
    );

    const done = await ctx.app.inject({
      method: "GET",
      url: `/integrations/slack/oauth/callback?code=good&state=${encodeURIComponent(state)}`,
    });
    expect(done.statusCode).toBe(302);
    expect(done.headers.location).toBe(
      "https://app.example.com/settings?tab=integrations&slack=connected",
    );
    const [row] = await ctx.db.select().from(integrations).where(eq(integrations.kind, "slack"));
    expect(row).toMatchObject({ orgId: ctx.orgA, externalId: "T1", name: "Acme Slack" });
    expect(row!.secret).toMatch(/^v1:/);
    expect(row!.secret).not.toContain("xoxb");
  });

  it("lists channels and routes one to the workspace", async () => {
    const [slack] = await ctx.db.select().from(integrations).where(eq(integrations.kind, "slack"));
    const list = await api(
      "GET",
      `/api/integrations/${slack!.id}/slack-channels`,
      ctx.users.viewer.token,
    );
    expect(list.body.data).toEqual([{ id: "C0FINOPS1", name: "finops" }]);

    const bad = await api("POST", "/api/integrations/channels", ctx.users.owner.token, {
      kind: "slack",
      integrationId: slack!.id,
      target: "#finops",
      events: ["approval"],
      minSeverity: "low",
    });
    expect(bad.status).toBe(400);

    const created = await api("POST", "/api/integrations/channels", ctx.users.owner.token, {
      kind: "slack",
      integrationId: slack!.id,
      target: "C0FINOPS1",
      name: "#finops",
      events: ["approval", "action_result"],
      minSeverity: "low",
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ kind: "slack", name: "#finops", enabled: true });

    const test = await api(
      "POST",
      `/api/integrations/channels/${created.body.id}/test`,
      ctx.users.owner.token,
    );
    expect(test).toMatchObject({ status: 200, body: { ok: true } });
    const post = calls.find((c) => c.url.endsWith("chat.postMessage"))!;
    expect(new URLSearchParams(post.body).get("text")).toBe("Tesseract test message");
  });

  it("rejects unsigned, stale or foreign clicks", async () => {
    expect((await slackClick({ user: "U_APPROVER", secret: "wrong" })).statusCode).toBe(401);
    const stale = await slackClick({
      user: "U_APPROVER",
      timestamp: Math.floor(Date.now() / 1000) - 600,
    });
    expect(stale.statusCode).toBe(401);

    const foreign = await slackClick({ user: "U_APPROVER", team: "T_OTHER" });
    expect(foreign.statusCode).toBe(200);
    expect(ephemeral()).toEqual([
      "This Slack workspace isn't connected to that Tesseract organization.",
    ]);
    // Org B never connected this workspace.
    calls = [];
    await slackClick({ user: "U_APPROVER", orgId: ctx.orgB });
    expect(ephemeral()[0]).toMatch(/isn't connected/);
    expect(await statusOf(ctx.action.pendingStop.id)).toBe("pending_approval");
  });

  it("tells viewers and strangers they can't decide", async () => {
    await slackClick({ user: "U_VIEWER" });
    await slackClick({ user: "U_STRANGER" });
    await slackClick({ user: "U_UNKNOWN" });
    expect(ephemeral()).toEqual([
      "Approving and rejecting needs the approver or admin role in Tesseract (you are viewer).",
      "stranger@elsewhere.dev isn't a member of this Tesseract organization. Ask an admin to invite you.",
      "Tesseract can't see your Slack email address, so it can't check your role. Decide in Tesseract instead.",
    ]);
    expect(await statusOf(ctx.action.pendingStop.id)).toBe("pending_approval");
  });

  it("approves from the message, runs the action and updates the card", async () => {
    const id = ctx.action.pendingStop.id;
    // The approval card was posted earlier, when the action became pending.
    await pipelineClient(queue).notify(ctx.orgA, { kind: "action", actionId: id });
    await queue.drain();
    expect(calls.filter((c) => c.url.endsWith("chat.postMessage"))).toHaveLength(1);

    calls = [];
    const res = await slackClick({ user: "U_APPROVER" });
    expect(res.statusCode).toBe(200);
    expect(ephemeral()).toEqual([]);
    expect(await statusOf(id)).toBe("approved");

    await queue.drain();
    expect(await statusOf(id)).toBe("success");
    const [decision] = await ctx.db
      .select()
      .from(actionEvents)
      .where(and(eq(actionEvents.actionId, id), eq(actionEvents.toStatus, "approved")));
    expect(decision).toMatchObject({
      actorType: "slack",
      actorUserId: ctx.users.approver.id,
      fromStatus: "pending_approval",
    });
    const updates = calls.filter((c) => c.url.endsWith("chat.update"));
    expect(updates.length).toBeGreaterThan(0);
    const last = new URLSearchParams(updates.at(-1)!.body);
    expect(last.get("text")).toBe("Done: Stop instance on idle");
    expect(last.get("blocks")).toContain("Approved by approver from Slack");
    expect(last.get("blocks")).not.toContain("tesseract_approve");

    // A second click is too late.
    calls = [];
    await slackClick({ user: "U_APPROVER", decision: "reject" });
    expect(ephemeral()).toEqual(["Too late: this action is already success."]);
  });
});

describe("Teams", () => {
  const activity = (over: Record<string, unknown>) => ({
    serviceUrl: SERVICE_URL,
    channelId: "msteams",
    from: { id: "29:approver", name: "Approver" },
    conversation: { id: `${TEAMS_CHANNEL};messageid=1`, tenantId: "tenant-1" },
    channelData: {
      tenant: { id: "tenant-1" },
      team: { id: "team-1", name: "Platform" },
      channel: { id: TEAMS_CHANNEL, name: "FinOps" },
    },
    ...over,
  });
  const send = (body: object, auth = "Bearer from-microsoft") =>
    ctx.app.inject({
      method: "POST",
      url: "/integrations/teams/messages",
      headers: { authorization: auth },
      payload: body,
    });

  it("links a channel with a one-time code", async () => {
    const { status, body } = await api(
      "POST",
      "/api/integrations/teams/link-code",
      ctx.users.owner.token,
    );
    expect(status).toBe(201);
    expect(body.code).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);

    expect(
      (await send(activity({ type: "message", text: "link x" }), "Bearer forged")).statusCode,
    ).toBe(401);

    const res = await send(
      activity({
        type: "message",
        id: "m1",
        text: `<at>Tesseract</at> link ${body.code.toLowerCase()}`,
      }),
    );
    expect(res.statusCode).toBe(200);
    const [channel] = await ctx.db
      .select()
      .from(notificationChannels)
      .where(eq(notificationChannels.kind, "teams"));
    expect(channel).toMatchObject({
      orgId: ctx.orgA,
      name: "Platform › FinOps",
      target: TEAMS_CHANNEL,
      config: { serviceUrl: SERVICE_URL, tenantId: "tenant-1" },
    });
    const reply = calls.find((c) => c.url.includes("/activities") && c.method === "POST")!;
    expect(JSON.parse(reply.body)).toMatchObject({ replyToId: "m1" });
    expect(JSON.parse(reply.body).text).toContain("Linked to **A**");

    calls = [];
    await send(activity({ type: "message", id: "m2", text: `link ${body.code}` }));
    expect(JSON.parse(calls.at(-1)!.body).text).toMatch(/invalid or has expired/);
  });

  it("approves and rejects from the card, for approvers only", async () => {
    const id = ctx.action.pendingStop.id;
    await resetPending(id);
    const invoke = (verb: string, from = "29:approver") =>
      send(
        activity({
          type: "invoke",
          name: "adaptiveCard/action",
          from: { id: from },
          value: {
            action: { type: "Action.Execute", verb, data: { orgId: ctx.orgA, actionId: id } },
          },
        }),
      );

    const denied = await invoke("approve", "29:viewer");
    expect(denied.json()).toMatchObject({
      statusCode: 200,
      type: "application/vnd.microsoft.activity.message",
      value: expect.stringMatching(/you are viewer/),
    });
    expect(await statusOf(id)).toBe("pending_approval");

    const ok = await invoke("reject");
    expect(ok.json().value).toBe("Rejected. It won't run.");
    expect(await statusOf(id)).toBe("rejected");
    const [e] = await ctx.db
      .select()
      .from(actionEvents)
      .where(and(eq(actionEvents.actionId, id), eq(actionEvents.toStatus, "rejected")));
    expect(e).toMatchObject({ actorType: "teams", actorUserId: ctx.users.approver.id });
    await queue.drain();
  });
});

describe("channels and email", () => {
  it("emails invites", async () => {
    const res = await api("POST", "/api/org/invites", ctx.users.owner.token, {
      email: "new.person@test.dev",
      role: "approver",
    });
    expect(res.status).toBe(201);
    expect(res.body.emailSent).toBe(true);
    expect(emails).toHaveLength(1);
    expect(emails[0]).toMatchObject({ to: "new.person@test.dev", subject: "Join A on Tesseract" });
    expect(emails[0]!.text).toContain(res.body.acceptUrl);
    expect(emails[0]!.text).toContain("as an approver");
  });

  it("creates, updates and deletes email channels", async () => {
    const created = await api("POST", "/api/integrations/channels", ctx.users.owner.token, {
      kind: "email",
      target: "OnCall@Test.dev",
      events: ["approval", "approval"],
      minSeverity: "high",
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      target: "oncall@test.dev",
      name: "oncall@test.dev",
      events: ["approval"],
    });

    const patched = await api(
      "PATCH",
      `/api/integrations/channels/${created.body.id}`,
      ctx.users.owner.token,
      {
        enabled: false,
        events: ["budget"],
      },
    );
    expect(patched.body).toMatchObject({ enabled: false, events: ["budget"] });

    const overview = await api("GET", "/api/integrations", ctx.users.viewer.token);
    expect(overview.body.channels.map((c: { kind: string }) => c.kind).sort()).toEqual([
      "email",
      "slack",
      "teams",
    ]);

    expect(
      (await api("DELETE", `/api/integrations/channels/${created.body.id}`, ctx.users.owner.token))
        .status,
    ).toBe(204);
    expect(
      (await api("DELETE", `/api/integrations/channels/${created.body.id}`, ctx.users.owner.token))
        .status,
    ).toBe(404);
  });

  it("disconnecting a workspace removes its channels", async () => {
    const [slack] = await ctx.db.select().from(integrations).where(eq(integrations.kind, "slack"));
    expect(
      (await api("DELETE", `/api/integrations/${slack!.id}`, ctx.users.owner.token)).status,
    ).toBe(204);
    const left = await ctx.db
      .select()
      .from(notificationChannels)
      .where(eq(notificationChannels.kind, "slack"));
    expect(left).toEqual([]);
  });
});
