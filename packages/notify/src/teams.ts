/**
 * Microsoft Teams through the Bot Framework: Adaptive Cards with
 * Action.Execute approve/reject buttons, the Bot Connector REST calls
 * Tesseract needs, and verification of the JWTs the Bot Framework signs.
 *
 * One Tesseract bot (an Azure Bot registration) serves every organization.
 * An admin links a Teams channel by creating a link code in Tesseract and
 * sending `link <code>` to the bot in that channel; the conversation is then
 * a notification channel for that organization. Button clicks arrive as
 * `adaptiveCard/action` invokes on POST /integrations/teams/messages.
 *
 * Plain fetch + jose rather than botbuilder: the API needs four REST calls
 * and one JWT check, and botbuilder's adapter expects to own the HTTP server.
 */
import type { Severity } from "@tesseract/shared";
import { createRemoteJWKSet, type JWTVerifyGetKey, jwtVerify } from "jose";
import { z } from "zod";
import type { Notice } from "./notice";

const BOT_ISSUER = "https://api.botframework.com";
const BOT_JWKS_URL = "https://login.botframework.com/v1/.well-known/keys";
const BOT_SCOPE = "https://api.botframework.com/.default";
const CARD_TYPE = "application/vnd.microsoft.card.adaptive";

/**
 * Bot Connector hosts. Activities name their own serviceUrl; outgoing calls
 * go only to these so a forged URL can't make Tesseract send its bot token
 * elsewhere (the JWT's serviceurl claim is checked as well).
 */
const SERVICE_HOSTS = [
  /(^|\.)trafficmanager\.net$/,
  /(^|\.)botframework\.com$/,
  /(^|\.)teams\.microsoft\.com$/,
  /(^|\.)teams\.microsoft\.us$/,
  /(^|\.)botframework\.azure\.us$/,
];

export function isBotServiceUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && SERVICE_HOSTS.some((re) => re.test(u.hostname));
  } catch {
    return false;
  }
}

export class TeamsApiError extends Error {
  constructor(
    readonly operation: string,
    readonly status: number,
    detail: string,
  ) {
    super(`Teams ${operation} failed (${status}): ${detail}`);
  }
}

export interface TeamsConversation {
  serviceUrl: string;
  conversationId: string;
}

export class TeamsClient {
  private readonly fetch: typeof fetch;
  private token: { value: string; expires: number } | null = null;

  constructor(
    private readonly opts: {
      appId: string;
      appPassword: string;
      /** Single-tenant bots get tokens from their own tenant; multi-tenant ones from botframework.com. */
      tenantId?: string | null;
      fetch?: typeof fetch;
      now?: () => number;
    },
  ) {
    this.fetch = opts.fetch ?? fetch;
  }

  /** Post a card as a new message (a new thread in a channel). Returns the activity id. */
  async sendCard(to: TeamsConversation, card: unknown): Promise<string> {
    const res = await this.request<{ id: string }>(
      "send",
      "POST",
      to,
      `/v3/conversations/${encodeURIComponent(to.conversationId)}/activities`,
      { type: "message", attachments: [{ contentType: CARD_TYPE, content: card }] },
    );
    return res.id;
  }

  async updateCard(to: TeamsConversation, activityId: string, card: unknown) {
    await this.request(
      "update",
      "PUT",
      to,
      `/v3/conversations/${encodeURIComponent(to.conversationId)}/activities/${encodeURIComponent(activityId)}`,
      { id: activityId, type: "message", attachments: [{ contentType: CARD_TYPE, content: card }] },
    );
  }

  async sendText(to: TeamsConversation, text: string, replyToId?: string) {
    await this.request(
      "reply",
      "POST",
      to,
      `/v3/conversations/${encodeURIComponent(to.conversationId)}/activities`,
      { type: "message", text, ...(replyToId ? { replyToId } : {}) },
    );
  }

  /** The member's email (or UPN), used to find their Tesseract account. */
  async memberEmail(to: TeamsConversation, userId: string): Promise<string | null> {
    const res = await this.request<{ email?: string; userPrincipalName?: string }>(
      "member",
      "GET",
      to,
      `/v3/conversations/${encodeURIComponent(to.conversationId)}/members/${encodeURIComponent(userId)}`,
    );
    return (res.email ?? res.userPrincipalName ?? null)?.toLowerCase() ?? null;
  }

  private async request<T>(
    operation: string,
    method: string,
    to: TeamsConversation,
    path: string,
    body?: unknown,
  ): Promise<T> {
    if (!isBotServiceUrl(to.serviceUrl)) {
      throw new TeamsApiError(operation, 0, `refusing service URL ${to.serviceUrl}`);
    }
    const res = await this.fetch(`${to.serviceUrl.replace(/\/$/, "")}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${await this.accessToken()}`,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!res.ok) throw new TeamsApiError(operation, res.status, await res.text().catch(() => ""));
    const text = await res.text();
    return (text ? JSON.parse(text) : {}) as T;
  }

  private async accessToken(): Promise<string> {
    const now = this.opts.now?.() ?? Date.now();
    if (this.token && this.token.expires > now) return this.token.value;
    const tenant = this.opts.tenantId || "botframework.com";
    const res = await this.fetch(
      `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/token`,
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "client_credentials",
          client_id: this.opts.appId,
          client_secret: this.opts.appPassword,
          scope: BOT_SCOPE,
        }).toString(),
      },
    );
    if (!res.ok) throw new TeamsApiError("token", res.status, await res.text().catch(() => ""));
    const json = (await res.json()) as { access_token: string; expires_in: number };
    // Renew five minutes early.
    this.token = { value: json.access_token, expires: now + (json.expires_in - 300) * 1000 };
    return json.access_token;
  }
}

// ─── Incoming requests ────────────────────────────────────────────────────────

/** Throws unless the request carries a valid Bot Framework token for this bot and service URL. */
export type BotTokenVerifier = (
  authorization: string | undefined,
  serviceUrl: string,
) => Promise<void>;

export function botFrameworkVerifier(
  appId: string,
  keys: JWTVerifyGetKey = createRemoteJWKSet(new URL(BOT_JWKS_URL)),
): BotTokenVerifier {
  return async (authorization, serviceUrl) => {
    const m = authorization ? /^Bearer\s+(\S+)$/i.exec(authorization) : null;
    if (!m) throw new Error("Missing bearer token");
    const { payload } = await jwtVerify(m[1]!, keys, {
      issuer: BOT_ISSUER,
      audience: appId,
      algorithms: ["RS256"],
      clockTolerance: 300,
    });
    if (payload.serviceurl !== undefined && payload.serviceurl !== serviceUrl) {
      throw new Error("Token was issued for a different service URL");
    }
  };
}

export const TeamsActivity = z.object({
  type: z.string(),
  id: z.string().optional(),
  name: z.string().optional(),
  serviceUrl: z.string(),
  channelId: z.string(),
  text: z.string().optional(),
  replyToId: z.string().optional(),
  from: z.object({ id: z.string(), name: z.string().optional() }),
  conversation: z.object({
    id: z.string(),
    tenantId: z.string().optional(),
    conversationType: z.string().optional(),
    name: z.string().optional(),
  }),
  channelData: z
    .object({
      tenant: z.object({ id: z.string() }).optional(),
      channel: z.object({ id: z.string(), name: z.string().optional() }).optional(),
      team: z.object({ id: z.string(), name: z.string().optional() }).optional(),
    })
    .optional(),
  value: z.unknown().optional(),
});
export type TeamsActivity = z.infer<typeof TeamsActivity>;

/**
 * Where new messages for this activity's channel should go: the channel
 * itself (a new thread), not the thread the activity came from.
 */
export function conversationOf(a: TeamsActivity): TeamsConversation & {
  tenantId: string | null;
  name: string;
} {
  const channel = a.channelData?.channel;
  return {
    serviceUrl: a.serviceUrl,
    conversationId: channel?.id ?? a.conversation.id.split(";")[0]!,
    tenantId: a.channelData?.tenant?.id ?? a.conversation.tenantId ?? null,
    name:
      [a.channelData?.team?.name, channel?.name ?? a.conversation.name]
        .filter(Boolean)
        .join(" › ") || "Teams chat",
  };
}

/** `@Tesseract link K7PM-Q2XD` → `K7PM-Q2XD`. Mentions arrive as `<at>…</at>`. */
export function linkCodeFrom(text: string | undefined): string | null {
  if (!text) return null;
  const plainText = text.replace(/<at>.*?<\/at>/gi, " ").replace(/<[^>]+>/g, " ");
  const m = /\blink\s+([A-Za-z0-9]{4}-?[A-Za-z0-9]{4})\b/i.exec(plainText);
  return m ? m[1]! : null;
}

const ExecuteValue = z.object({
  action: z.object({
    type: z.literal("Action.Execute"),
    verb: z.enum(["approve", "reject"]),
    data: z.object({ orgId: z.uuid(), actionId: z.uuid() }),
  }),
});

export function parseTeamsDecision(a: TeamsActivity) {
  if (a.type !== "invoke" || a.name !== "adaptiveCard/action") return null;
  const parsed = ExecuteValue.safeParse(a.value);
  if (!parsed.success) return null;
  const { verb, data } = parsed.data.action;
  return { decision: verb, orgId: data.orgId, actionId: data.actionId };
}

/** Body for an `adaptiveCard/action` invoke response that replaces the card. */
export const cardInvokeResponse = (card: unknown) => ({
  statusCode: 200,
  type: CARD_TYPE,
  value: card,
});

/** Body for an invoke response that shows a message instead of changing the card. */
export const messageInvokeResponse = (text: string) => ({
  statusCode: 200,
  type: "application/vnd.microsoft.activity.message",
  value: text,
});

// ─── Rendering ────────────────────────────────────────────────────────────────

const SEVERITY_COLOR: Record<Severity, string> = {
  critical: "Attention",
  high: "Warning",
  medium: "Accent",
  low: "Default",
};

export function teamsCard(n: Notice): Record<string, unknown> {
  const body: unknown[] = [
    {
      type: "TextBlock",
      text: n.title,
      weight: "Bolder",
      size: "Medium",
      wrap: true,
      color: n.severity ? SEVERITY_COLOR[n.severity] : "Default",
    },
    { type: "TextBlock", text: n.summary, wrap: true },
  ];
  if (n.fields.length) {
    body.push({
      type: "FactSet",
      facts: n.fields.map((f) => ({ title: f.label, value: f.value })),
    });
  }
  if (n.context) {
    body.push({ type: "TextBlock", text: n.context, isSubtle: true, size: "Small", wrap: true });
  }

  const actions: unknown[] = [];
  if (n.approval) {
    const data = { orgId: n.approval.orgId, actionId: n.approval.actionId };
    actions.push(
      { type: "Action.Execute", title: "Approve", verb: "approve", style: "positive", data },
      { type: "Action.Execute", title: "Reject", verb: "reject", style: "destructive", data },
    );
  }
  actions.push({ type: "Action.OpenUrl", title: n.link.label, url: n.link.url });

  return {
    type: "AdaptiveCard",
    $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
    version: "1.4",
    body,
    actions,
  };
}
