import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { describe, expect, it, vi } from "vitest";
import { createNotifyServices, NotifyEnv } from "./config";
import { renderInviteEmail, renderNoticeEmail } from "./email";
import { type ActionView, actionNotice, budgetNotice, budgetSeverity } from "./notice";
import { generateLinkCode, hashLinkCode, SecretBox } from "./secrets";
import {
  parseSlackInteraction,
  SLACK_ACTION,
  SlackClient,
  slackMessage,
  slackSignature,
  verifySlackSignature,
} from "./slack";
import {
  botFrameworkVerifier,
  conversationOf,
  isBotServiceUrl,
  linkCodeFrom,
  parseTeamsDecision,
  TeamsActivity,
  TeamsClient,
  teamsCard,
} from "./teams";

const KEY = Buffer.alloc(32, 7).toString("base64");
const ORG = "6f1c3c2e-8a0b-4c55-9d7e-0d1f3b2a9c11";
const ACTION = "0b7e6a52-31a4-4f6e-8a56-2c5d9e7f1a20";

const action = (over: Partial<ActionView> = {}): ActionView => ({
  id: ACTION,
  actionType: "stop_instance",
  status: "pending_approval",
  policyReason: "Production resources always need approval",
  reversible: true,
  savingsMonthlyProjected: 61.32,
  dryRun: false,
  details: {},
  ...over,
});
const resource = { name: "web-1", externalId: "i-123", resourceType: "compute" as const };
const pending = () =>
  actionNotice({
    appUrl: "https://app.example.com/",
    orgId: ORG,
    action: action(),
    resource,
    severity: "high",
  });

describe("SecretBox", () => {
  const box = new SecretBox(KEY);

  it("round-trips and never stores plaintext", () => {
    const sealed = box.seal("xoxb-secret");
    expect(sealed).toMatch(/^v1:/);
    expect(sealed).not.toContain("xoxb");
    expect(box.open(sealed)).toBe("xoxb-secret");
  });

  it("rejects tampered ciphertext and the wrong key", () => {
    const sealed = box.seal("xoxb-secret");
    // Flip one bit of the ciphertext body (not a base64 character, which
    // could decode to the same bytes).
    const [version, payload] = sealed.split(":");
    const bytes = Buffer.from(payload as string, "base64url");
    bytes[bytes.length - 1] = (bytes[bytes.length - 1] as number) ^ 1;
    const flipped = `${version}:${bytes.toString("base64url")}`;
    expect(() => box.open(flipped)).toThrow();
    expect(() => new SecretBox(Buffer.alloc(32, 9).toString("base64")).open(sealed)).toThrow();
  });

  it("refuses keys that aren't 32 bytes", () => {
    expect(() => new SecretBox("c2hvcnQ=")).toThrow(/32 bytes/);
  });

  it("signs state that expires and can't be edited", () => {
    const token = box.sign({ orgId: ORG }, 60_000, 1_000);
    expect(box.verify(token, 2_000)).toEqual({ orgId: ORG });
    expect(box.verify(token, 70_000)).toBeNull();
    const [body, mac] = token.split(".");
    const forged = Buffer.from(JSON.stringify({ orgId: "other", exp: 9e15 })).toString("base64url");
    expect(box.verify(`${forged}.${mac}`, 2_000)).toBeNull();
    expect(box.verify(`${body}.x${mac!.slice(1)}`, 2_000)).toBeNull();
  });
});

describe("link codes", () => {
  it("are readable and hash the same however they're typed", () => {
    const code = generateLinkCode();
    expect(code).toMatch(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
    expect(hashLinkCode(code.toLowerCase().replace("-", " "))).toBe(hashLinkCode(code));
  });
});

describe("notices", () => {
  it("carries approval buttons only while pending", () => {
    const n = pending();
    expect(n.event).toBe("approval");
    expect(n.title).toBe("Approval needed: Stop instance on web-1");
    expect(n.approval).toEqual({ orgId: ORG, actionId: ACTION });
    expect(n.link.url).toBe(`https://app.example.com/actions?id=${ACTION}`);

    const decided = actionNotice({
      appUrl: "https://app.example.com",
      orgId: ORG,
      action: action({ status: "approved" }),
      resource,
      severity: "high",
      decision: { by: "Ada", via: "slack", note: null },
    });
    expect(decided.approval).toBeUndefined();
    expect(decided.context).toBe("Approved by Ada from Slack");
    expect(decided.event).toBe("action_result");
  });

  it("says who rejected, with their note", () => {
    const n = actionNotice({
      appUrl: "https://app.example.com",
      orgId: ORG,
      action: action({ status: "rejected" }),
      resource,
      severity: null,
      decision: { by: "Grace", via: "web", note: "Needed for the demo" },
    });
    expect(n.title).toBe("Rejected: Stop instance on web-1");
    expect(n.context).toBe("Rejected by Grace in Tesseract: “Needed for the demo”");
  });

  it("maps budget thresholds to severities", () => {
    expect(budgetSeverity(50)).toBe("low");
    expect(budgetSeverity(80)).toBe("medium");
    expect(budgetSeverity(90)).toBe("high");
    expect(budgetSeverity(100)).toBe("critical");
    const n = budgetNotice({
      appUrl: "https://app.example.com",
      budget: {
        name: "Compute",
        threshold: 100,
        percentUsed: 104,
        currentSpend: 1040,
        monthlyLimit: 1000,
      },
    });
    expect(n.title).toBe("Budget exceeded: Compute");
  });
});

describe("Slack", () => {
  const secret = "8f742231b10e8888abcd99yyyzzz85a5";

  it("verifies signatures like Slack computes them", () => {
    const body = "payload=%7B%7D";
    const ts = "1531420618";
    const now = 1531420618_000;
    const sig = slackSignature(secret, ts, body);
    expect(
      verifySlackSignature({
        signingSecret: secret,
        timestamp: ts,
        signature: sig,
        rawBody: body,
        now,
      }),
    ).toBe(true);
    expect(
      verifySlackSignature({
        signingSecret: secret,
        timestamp: ts,
        signature: sig,
        rawBody: `${body}x`,
        now,
      }),
    ).toBe(false);
    expect(
      verifySlackSignature({
        signingSecret: "other",
        timestamp: ts,
        signature: sig,
        rawBody: body,
        now,
      }),
    ).toBe(false);
    // Replayed six minutes later.
    expect(
      verifySlackSignature({
        signingSecret: secret,
        timestamp: ts,
        signature: sig,
        rawBody: body,
        now: now + 360_000,
      }),
    ).toBe(false);
    expect(
      verifySlackSignature({
        signingSecret: secret,
        timestamp: undefined,
        signature: sig,
        rawBody: body,
        now,
      }),
    ).toBe(false);
  });

  it("renders approve/reject with confirmations and escapes mrkdwn", () => {
    const n = { ...pending(), summary: "a <b> & c" };
    const msg = slackMessage(n);
    const json = JSON.stringify(msg.blocks);
    expect(json).toContain("a &lt;b&gt; &amp; c");
    const actions = msg.blocks.find((b) => (b as { type: string }).type === "actions") as {
      elements: { action_id: string; value?: string; confirm?: unknown; url?: string }[];
    };
    expect(actions.elements.map((e) => e.action_id)).toEqual([
      SLACK_ACTION.approve,
      SLACK_ACTION.reject,
      SLACK_ACTION.open,
    ]);
    expect(actions.elements[0]!.confirm).toBeDefined();
    expect(JSON.parse(actions.elements[0]!.value!)).toEqual({ o: ORG, a: ACTION });
  });

  it("parses button clicks and ignores everything else", () => {
    const click = (action_id: string, value?: string) =>
      JSON.stringify({
        type: "block_actions",
        team: { id: "T1" },
        user: { id: "U1", name: "ada" },
        container: { message_ts: "171.1", channel_id: "C1" },
        response_url: "https://hooks.slack.com/actions/T1/1/abc",
        actions: [{ action_id, value }],
      });
    const value = JSON.stringify({ o: ORG, a: ACTION });
    expect(parseSlackInteraction(click(SLACK_ACTION.approve, value))).toMatchObject({
      decision: "approve",
      orgId: ORG,
      actionId: ACTION,
      teamId: "T1",
      slackUserId: "U1",
      channelId: "C1",
      messageTs: "171.1",
    });
    expect(parseSlackInteraction(click(SLACK_ACTION.open))).toBeNull();
    expect(parseSlackInteraction(JSON.stringify({ type: "view_submission" }))).toBeNull();
    expect(() => parseSlackInteraction(click(SLACK_ACTION.reject, '{"o":"x","a":"y"}'))).toThrow();
  });

  it("sends form-encoded Web API calls and surfaces Slack errors", async () => {
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = new URLSearchParams(String(init?.body));
      if (body.get("channel") === "C404") {
        return Response.json({ ok: false, error: "channel_not_found" });
      }
      return Response.json({ ok: true, ts: "1.2", channel: body.get("channel") });
    });
    const client = new SlackClient({
      clientId: "id",
      clientSecret: "s",
      fetch: fetchMock as typeof fetch,
    });
    const msg = slackMessage(pending());
    await expect(client.postMessage("xoxb-1", "C1", msg)).resolves.toEqual({
      ts: "1.2",
      channel: "C1",
    });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://slack.com/api/chat.postMessage");
    expect((init!.headers as Record<string, string>).authorization).toBe("Bearer xoxb-1");
    expect(JSON.parse(new URLSearchParams(String(init!.body)).get("blocks")!)).toEqual(msg.blocks);
    await expect(client.postMessage("xoxb-1", "C404", msg)).rejects.toThrow(/channel_not_found/);
  });

  it("only answers on Slack's own response URLs", async () => {
    const client = new SlackClient({ clientId: "id", clientSecret: "s", fetch: vi.fn() as never });
    await expect(client.respondEphemeral("https://evil.example.com/x", "hi")).rejects.toThrow();
  });
});

describe("Teams", () => {
  it("renders Action.Execute buttons while pending", () => {
    const card = teamsCard(pending()) as {
      actions: { type: string; verb?: string; data?: unknown }[];
    };
    expect(card.actions.map((a) => a.verb ?? a.type)).toEqual([
      "approve",
      "reject",
      "Action.OpenUrl",
    ]);
    expect(card.actions[0]!.data).toEqual({ orgId: ORG, actionId: ACTION });
  });

  it("reads link codes and decisions from activities", () => {
    expect(linkCodeFrom("<at>Tesseract</at> link k7pm-q2xd")).toBe("k7pm-q2xd");
    expect(linkCodeFrom("hello")).toBeNull();
    const activity = TeamsActivity.parse({
      type: "invoke",
      name: "adaptiveCard/action",
      serviceUrl: "https://smba.trafficmanager.net/amer/",
      channelId: "msteams",
      from: { id: "29:1" },
      conversation: { id: "19:abc@thread.tacv2;messageid=123" },
      channelData: {
        channel: { id: "19:abc@thread.tacv2", name: "FinOps" },
        team: { id: "t", name: "Platform" },
      },
      value: {
        action: { type: "Action.Execute", verb: "reject", data: { orgId: ORG, actionId: ACTION } },
      },
    });
    expect(parseTeamsDecision(activity)).toEqual({
      decision: "reject",
      orgId: ORG,
      actionId: ACTION,
    });
    expect(conversationOf(activity)).toMatchObject({
      conversationId: "19:abc@thread.tacv2",
      name: "Platform › FinOps",
    });
  });

  it("only calls Bot Connector hosts", () => {
    expect(isBotServiceUrl("https://smba.trafficmanager.net/amer/")).toBe(true);
    expect(isBotServiceUrl("https://evil.example.com/")).toBe(false);
    expect(isBotServiceUrl("http://smba.trafficmanager.net/")).toBe(false);
    expect(isBotServiceUrl("https://trafficmanager.net.evil.com/")).toBe(false);
  });

  it("verifies Bot Framework tokens: issuer, audience and service URL", async () => {
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256" };
    const verify = botFrameworkVerifier("app-id", createLocalJWKSet({ keys: [jwk] }));
    const sign = (
      claims: Record<string, unknown>,
      aud = "app-id",
      iss = "https://api.botframework.com",
    ) =>
      new SignJWT(claims)
        .setProtectedHeader({ alg: "RS256", kid: "k1" })
        .setIssuer(iss)
        .setAudience(aud)
        .setIssuedAt()
        .setExpirationTime("5m")
        .sign(privateKey);
    const url = "https://smba.trafficmanager.net/amer/";
    await expect(verify(`Bearer ${await sign({ serviceurl: url })}`, url)).resolves.toBeUndefined();
    await expect(
      verify(`Bearer ${await sign({ serviceurl: url })}`, "https://smba.trafficmanager.net/emea/"),
    ).rejects.toThrow();
    await expect(verify(`Bearer ${await sign({}, "other-app")}`, url)).rejects.toThrow();
    await expect(
      verify(`Bearer ${await sign({}, "app-id", "https://evil")}`, url),
    ).rejects.toThrow();
    await expect(verify(undefined, url)).rejects.toThrow();
  });

  it("caches the bot token between calls", async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request) =>
      String(url).includes("login.microsoftonline.com")
        ? Response.json({ access_token: "tok", expires_in: 3600 })
        : Response.json({ id: "act-1" }),
    );
    const client = new TeamsClient({
      appId: "a",
      appPassword: "p",
      tenantId: "tenant-1",
      fetch: fetchMock as typeof fetch,
    });
    const to = {
      serviceUrl: "https://smba.trafficmanager.net/amer/",
      conversationId: "19:abc@thread.tacv2",
    };
    await expect(client.sendCard(to, { type: "AdaptiveCard" })).resolves.toBe("act-1");
    await client.updateCard(to, "act-1", { type: "AdaptiveCard" });
    const urls = fetchMock.mock.calls.map((c) => String(c[0]));
    expect(urls.filter((u) => u.includes("login.microsoftonline.com/tenant-1/"))).toHaveLength(1);
    expect(urls[1]).toBe(
      "https://smba.trafficmanager.net/amer/v3/conversations/19%3Aabc%40thread.tacv2/activities",
    );
  });
});

describe("email", () => {
  it("renders notices with an HTML-escaped body and a text part", () => {
    const n = { ...pending(), summary: "<script>alert(1)</script>" };
    const msg = renderNoticeEmail(n, "ops@example.com");
    expect(msg.subject).toBe("[Action needed] Approval needed: Stop instance on web-1");
    expect(msg.html).toMatch(/^<!DOCTYPE html>/);
    expect(msg.html).not.toContain("<script>");
    expect(msg.html).toContain("Review and decide");
    expect(msg.text).toContain(`Review and decide: https://app.example.com/actions?id=${ACTION}`);
  });

  it("renders invites", () => {
    const msg = renderInviteEmail("new@example.com", {
      orgName: "Acme",
      inviterName: "Ada",
      role: "admin",
      acceptUrl: "https://app.example.com/invite#token=abc",
      expiresAt: new Date("2026-12-14T10:00:00Z"),
    });
    expect(msg.subject).toBe("Join Acme on Tesseract");
    expect(msg.text).toContain("as an admin");
    expect(msg.html).toContain('href="https://app.example.com/invite#token=abc"');
  });
});

describe("createNotifyServices", () => {
  const log = vi.fn();

  it("turns on only what is configured", () => {
    const s = createNotifyServices(NotifyEnv.parse({}), { production: false, log });
    expect(s.slack).toBeNull();
    expect(s.teams).toBeNull();
    expect(s.email?.mode).toBe("log");
    // The development key is valid.
    expect(s.secrets.open(s.secrets.seal("x"))).toBe("x");
    expect(createNotifyServices(NotifyEnv.parse({}), { production: true, log }).email).toBeNull();
  });

  it("needs SECRETS_KEY for Slack in production", () => {
    const env = NotifyEnv.parse({
      SLACK_CLIENT_ID: "1",
      SLACK_CLIENT_SECRET: "2",
      SLACK_SIGNING_SECRET: "3",
    });
    expect(() => createNotifyServices(env, { production: true, log })).toThrow(/SECRETS_KEY/);
    expect(
      createNotifyServices({ ...env, SECRETS_KEY: KEY }, { production: true, log }).slack,
    ).not.toBeNull();
  });
});
