/**
 * Slack: Block Kit messages with approve/reject buttons, the Web API calls
 * Tesseract needs, OAuth install, and request-signature verification.
 *
 * One Tesseract Slack app serves every organization. Each organization
 * installs it into its workspace ("Add to Slack"); the bot token from that
 * install is stored encrypted per organization. Button clicks come back to
 * POST /integrations/slack/interactions, signed with the app's signing secret.
 *
 * Plain fetch rather than @slack/bolt: the API already routes HTTP and only
 * needs signature checks plus a handful of Web API methods, and Bolt's
 * receiver model would sit beside Fastify rather than inside it.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import type { Severity } from "@tesseract/shared";
import { z } from "zod";
import type { Notice } from "./notice";

export const SLACK_SCOPES = [
  "chat:write",
  "chat:write.public",
  "channels:read",
  "users:read",
  "users:read.email",
] as const;

export const SLACK_ACTION = {
  approve: "tesseract_approve",
  reject: "tesseract_reject",
  open: "tesseract_open",
} as const;

/** Slack retries requests that aren't answered; reject anything older than this. */
const MAX_SKEW_SECONDS = 5 * 60;

export class SlackApiError extends Error {
  constructor(
    readonly method: string,
    readonly code: string,
    /** Seconds to wait, when Slack rate-limited the call. */
    readonly retryAfter?: number,
  ) {
    super(`Slack ${method} failed: ${code}`);
  }
}

export interface SlackMessage {
  /** Fallback for notifications and screen readers. */
  text: string;
  blocks: unknown[];
}

export interface SlackInstall {
  teamId: string;
  teamName: string;
  botToken: string;
  botUserId: string | null;
}

export interface SlackChannel {
  id: string;
  name: string;
}

export class SlackClient {
  private readonly fetch: typeof fetch;

  constructor(
    private readonly opts: {
      clientId: string;
      clientSecret: string;
      fetch?: typeof fetch;
    },
  ) {
    this.fetch = opts.fetch ?? fetch;
  }

  installUrl(redirectUri: string, state: string): string {
    const q = new URLSearchParams({
      client_id: this.opts.clientId,
      scope: SLACK_SCOPES.join(","),
      redirect_uri: redirectUri,
      state,
    });
    return `https://slack.com/oauth/v2/authorize?${q}`;
  }

  async exchangeCode(code: string, redirectUri: string): Promise<SlackInstall> {
    const res = await this.form<{
      access_token: string;
      bot_user_id?: string;
      team: { id: string; name: string };
    }>("oauth.v2.access", {
      code,
      redirect_uri: redirectUri,
      client_id: this.opts.clientId,
      client_secret: this.opts.clientSecret,
    });
    return {
      teamId: res.team.id,
      teamName: res.team.name,
      botToken: res.access_token,
      botUserId: res.bot_user_id ?? null,
    };
  }

  async postMessage(token: string, channel: string, msg: SlackMessage) {
    const res = await this.call<{ ts: string; channel: string }>("chat.postMessage", token, {
      channel,
      text: msg.text,
      blocks: msg.blocks,
      unfurl_links: false,
    });
    return { ts: res.ts, channel: res.channel };
  }

  async updateMessage(token: string, channel: string, ts: string, msg: SlackMessage) {
    await this.call("chat.update", token, { channel, ts, text: msg.text, blocks: msg.blocks });
  }

  /** The user's email, or null if Slack doesn't share it (bots, missing scope). */
  async userEmail(token: string, userId: string): Promise<string | null> {
    const res = await this.call<{ user?: { profile?: { email?: string } } }>("users.info", token, {
      user: userId,
    });
    return res.user?.profile?.email?.toLowerCase() ?? null;
  }

  /** Public, unarchived channels, sorted by name. The bot can post to these without an invite. */
  async listChannels(token: string, max = 1000): Promise<SlackChannel[]> {
    const out: SlackChannel[] = [];
    let cursor: string | undefined;
    do {
      const res = await this.call<{
        channels: { id: string; name: string }[];
        response_metadata?: { next_cursor?: string };
      }>("conversations.list", token, {
        types: "public_channel",
        exclude_archived: true,
        limit: 200,
        ...(cursor ? { cursor } : {}),
      });
      out.push(...res.channels.map((c) => ({ id: c.id, name: c.name })));
      cursor = res.response_metadata?.next_cursor || undefined;
    } while (cursor && out.length < max);
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Reply only to the person who clicked (e.g. "you need the approver role"). */
  async respondEphemeral(responseUrl: string, text: string) {
    if (!isSlackResponseUrl(responseUrl)) throw new Error("Not a Slack response URL");
    await this.fetch(responseUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ response_type: "ephemeral", replace_original: false, text }),
    });
  }

  /** Form-encoded: every Web API method accepts it, while some read methods reject JSON. */
  private async call<T>(method: string, token: string, body: Record<string, unknown>) {
    const fields = Object.fromEntries(
      Object.entries(body).map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)]),
    );
    return this.form<T>(method, fields, { authorization: `Bearer ${token}` });
  }

  private async form<T>(
    method: string,
    body: Record<string, string>,
    headers: Record<string, string> = {},
  ) {
    const res = await this.fetch(`https://slack.com/api/${method}`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(body).toString(),
    });
    return this.parse<T>(method, res);
  }

  private async parse<T>(method: string, res: Response): Promise<T> {
    if (res.status === 429) {
      throw new SlackApiError(method, "rate_limited", Number(res.headers.get("retry-after") ?? 30));
    }
    const json = (await res.json().catch(() => ({ ok: false, error: `http_${res.status}` }))) as {
      ok: boolean;
      error?: string;
    } & T;
    if (!json.ok) throw new SlackApiError(method, json.error ?? "unknown_error");
    return json;
  }
}

function isSlackResponseUrl(url: string) {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && u.hostname === "hooks.slack.com";
  } catch {
    return false;
  }
}

// ─── Request verification ─────────────────────────────────────────────────────

/**
 * Checks `X-Slack-Signature` against the raw request body.
 * https://api.slack.com/authentication/verifying-requests-from-slack
 */
export function verifySlackSignature(opts: {
  signingSecret: string;
  timestamp: string | undefined;
  signature: string | undefined;
  rawBody: string;
  now?: number;
}): boolean {
  const { timestamp, signature } = opts;
  if (!timestamp || !signature || !/^\d+$/.test(timestamp)) return false;
  const nowSeconds = Math.floor((opts.now ?? Date.now()) / 1000);
  if (Math.abs(nowSeconds - Number(timestamp)) > MAX_SKEW_SECONDS) return false;
  const expected = Buffer.from(slackSignature(opts.signingSecret, timestamp, opts.rawBody));
  const given = Buffer.from(signature);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

/** `v0=<hex hmac>`; exported so tests can sign requests like Slack does. */
export function slackSignature(signingSecret: string, timestamp: string, rawBody: string) {
  return `v0=${createHmac("sha256", signingSecret).update(`v0:${timestamp}:${rawBody}`).digest("hex")}`;
}

// ─── Interactions ─────────────────────────────────────────────────────────────

const ButtonValue = z.object({ o: z.uuid(), a: z.uuid() });

const BlockActions = z.object({
  type: z.literal("block_actions"),
  team: z.object({ id: z.string() }),
  user: z.object({ id: z.string(), name: z.string().optional(), username: z.string().optional() }),
  channel: z.object({ id: z.string() }).optional(),
  container: z.object({ message_ts: z.string().optional(), channel_id: z.string().optional() }),
  response_url: z.string().optional(),
  actions: z.array(z.object({ action_id: z.string(), value: z.string().optional() })).min(1),
});

export interface SlackDecisionRequest {
  decision: "approve" | "reject";
  orgId: string;
  actionId: string;
  teamId: string;
  slackUserId: string;
  slackUserName: string | null;
  channelId: string | null;
  messageTs: string | null;
  responseUrl: string | null;
}

/**
 * The decision in a button click, or null for anything else (the "Open"
 * link button, other interaction types). Throws on a malformed payload.
 */
export function parseSlackInteraction(payload: string): SlackDecisionRequest | null {
  const parsed = BlockActions.safeParse(JSON.parse(payload));
  if (!parsed.success) return null;
  const p = parsed.data;
  const action = p.actions[0]!;
  const decision =
    action.action_id === SLACK_ACTION.approve
      ? "approve"
      : action.action_id === SLACK_ACTION.reject
        ? "reject"
        : null;
  if (!decision || !action.value) return null;
  const value = ButtonValue.parse(JSON.parse(action.value));
  return {
    decision,
    orgId: value.o,
    actionId: value.a,
    teamId: p.team.id,
    slackUserId: p.user.id,
    slackUserName: p.user.name ?? p.user.username ?? null,
    channelId: p.container.channel_id ?? p.channel?.id ?? null,
    messageTs: p.container.message_ts ?? null,
    responseUrl: p.response_url ?? null,
  };
}

// ─── Rendering ────────────────────────────────────────────────────────────────

const SEVERITY_EMOJI: Record<Severity, string> = {
  critical: ":red_circle:",
  high: ":large_orange_circle:",
  medium: ":large_yellow_circle:",
  low: ":white_circle:",
};

/** Slack mrkdwn treats &, < and > as control characters. */
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const plain = (text: string) => ({ type: "plain_text", text, emoji: true });

export function slackMessage(n: Notice): SlackMessage {
  const icon = n.severity ? `${SEVERITY_EMOJI[n.severity]} ` : "";
  const blocks: unknown[] = [
    {
      type: "section",
      text: { type: "mrkdwn", text: `${icon}*${esc(n.title)}*\n${esc(n.summary)}` },
    },
  ];
  if (n.fields.length) {
    blocks.push({
      type: "section",
      fields: n.fields
        .slice(0, 10)
        .map((f) => ({ type: "mrkdwn", text: `*${esc(f.label)}*\n${esc(f.value)}` })),
    });
  }

  const open = {
    type: "button",
    action_id: SLACK_ACTION.open,
    text: plain(n.link.label),
    url: n.link.url,
  };
  if (n.approval) {
    const value = JSON.stringify({ o: n.approval.orgId, a: n.approval.actionId });
    const confirm = (title: string, text: string, ok: string) => ({
      title: plain(title),
      text: { type: "mrkdwn", text },
      confirm: plain(ok),
      deny: plain("Cancel"),
    });
    blocks.push({
      type: "actions",
      block_id: `approval:${n.approval.actionId}`,
      elements: [
        {
          type: "button",
          action_id: SLACK_ACTION.approve,
          style: "primary",
          text: plain("Approve"),
          value,
          confirm: confirm("Approve this action?", esc(n.title), "Approve"),
        },
        {
          type: "button",
          action_id: SLACK_ACTION.reject,
          style: "danger",
          text: plain("Reject"),
          value,
          confirm: confirm("Reject this action?", "It will not run.", "Reject"),
        },
        open,
      ],
    });
  } else {
    blocks.push({ type: "actions", elements: [open] });
  }
  if (n.context) {
    blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: esc(n.context) }] });
  }
  return { text: n.title, blocks };
}
