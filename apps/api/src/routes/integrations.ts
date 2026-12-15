/**
 * Integrations (connected Slack workspaces, Teams tenants) and notification
 * channels: where alerts and approval requests go, and which ones.
 * Reading is open to every member; changing anything needs the admin role.
 */
import {
  type Database,
  integrationLinkCodes,
  integrations,
  notificationChannels,
  notificationDeliveries,
  organizations,
} from "@tesseract/db";
import {
  deliver,
  generateLinkCode,
  hashLinkCode,
  NotConfiguredError,
  SlackApiError,
  testNotice,
} from "@tesseract/notify";
import { targetFor } from "@tesseract/pipeline";
import { NotificationEvent, NotificationKind, Severity } from "@tesseract/shared";
import { and, desc, eq } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { HttpError, notFound } from "../lib/http-errors";
import { ErrorResponse, errors, IdParams, IsoDate } from "../schemas";

/** How long an admin has to finish the Slack install, and to use a Teams link code. */
export const SLACK_STATE_TTL_MS = 15 * 60_000;
export const LINK_CODE_TTL_MS = 30 * 60_000;

const Integration = z
  .object({
    id: z.uuid(),
    kind: z.enum(["slack", "teams"]),
    name: z.string(),
    externalId: z.string(),
    createdAt: IsoDate,
  })
  .meta({ id: "Integration" });

const Delivery = z
  .object({
    status: z.enum(["sent", "failed"]),
    event: NotificationEvent,
    at: IsoDate,
    error: z.string().nullable(),
  })
  .meta({ id: "NotificationDelivery" });

const Channel = z
  .object({
    id: z.uuid(),
    kind: NotificationKind,
    integrationId: z.uuid().nullable(),
    name: z.string(),
    target: z.string(),
    events: z.array(NotificationEvent),
    minSeverity: Severity,
    enabled: z.boolean(),
    createdAt: IsoDate,
    lastDelivery: Delivery.nullable(),
  })
  .meta({ id: "NotificationChannel" });

const Availability = z.object({
  available: z.boolean(),
  /** Why not, when unavailable. */
  reason: z.string().nullable(),
});

const Overview = z
  .object({
    slack: Availability,
    teams: Availability,
    email: Availability.extend({
      /** `log`: development server, messages go to the API log instead of being sent. */
      mode: z.enum(["resend", "log"]).nullable(),
    }),
    integrations: z.array(Integration),
    channels: z.array(Channel),
  })
  .meta({ id: "IntegrationsOverview" });

const ChannelSettings = z.object({
  name: z.string().trim().min(1).max(100),
  events: z.array(NotificationEvent).min(1, "Pick at least one event"),
  minSeverity: Severity,
  enabled: z.boolean(),
});

const CreateChannel = ChannelSettings.partial({ name: true, enabled: true }).extend({
  kind: z.enum(["slack", "email"]),
  /** Slack: the connected workspace. */
  integrationId: z.uuid().optional(),
  /** Slack channel id (C…) or an email address. */
  target: z.string().trim().min(1).max(320),
});

type ChannelRow = typeof notificationChannels.$inferSelect;
type DeliveryRow = typeof notificationDeliveries.$inferSelect;

function channelDto(c: ChannelRow, last: DeliveryRow | undefined): z.output<typeof Channel> {
  return {
    id: c.id,
    kind: c.kind,
    integrationId: c.integrationId,
    name: c.name,
    target: c.target,
    events: c.events,
    minSeverity: c.minSeverity,
    enabled: c.enabled,
    createdAt: c.createdAt,
    lastDelivery: last
      ? { status: last.status, event: last.event, at: last.createdAt, error: last.error }
      : null,
  };
}

const badRequest = (message: string) => new HttpError(400, message);

export const integrationsRoutes: FastifyPluginAsyncZod<{ db: Database }> = async (app, opts) => {
  const s = app.notify;
  const missing = (vars: string) => `Set ${vars} on the API server to enable this.`;

  app.get(
    "",
    {
      schema: {
        tags: ["integrations"],
        operationId: "getIntegrations",
        description: "What this server can send through, connected workspaces, and channels.",
        response: { 200: Overview, ...errors },
      },
    },
    async (req) => {
      const { rows, channels, last } = await req.inOrg(async (tx) => {
        const rows = await tx
          .select()
          .from(integrations)
          .where(eq(integrations.orgId, req.orgId))
          .orderBy(integrations.createdAt);
        const channels = await tx
          .select()
          .from(notificationChannels)
          .where(eq(notificationChannels.orgId, req.orgId))
          .orderBy(notificationChannels.createdAt);
        // Latest delivery per channel.
        const last = await tx
          .selectDistinctOn([notificationDeliveries.channelId])
          .from(notificationDeliveries)
          .where(eq(notificationDeliveries.orgId, req.orgId))
          .orderBy(notificationDeliveries.channelId, desc(notificationDeliveries.createdAt));
        return { rows, channels, last };
      });
      const lastBy = new Map(last.map((d) => [d.channelId, d]));
      return {
        slack: {
          available: Boolean(s.slack),
          reason: s.slack
            ? null
            : missing("SLACK_CLIENT_ID, SLACK_CLIENT_SECRET and SLACK_SIGNING_SECRET"),
        },
        teams: {
          available: Boolean(s.teams),
          reason: s.teams ? null : missing("TEAMS_APP_ID and TEAMS_APP_PASSWORD"),
        },
        email: {
          available: Boolean(s.email),
          reason: s.email ? null : missing("RESEND_API_KEY and EMAIL_FROM"),
          mode: s.email?.mode ?? null,
        },
        integrations: rows.map((r) => ({
          id: r.id,
          kind: r.kind,
          name: r.name,
          externalId: r.externalId,
          createdAt: r.createdAt,
        })),
        channels: channels.map((c) => channelDto(c, lastBy.get(c.id))),
      };
    },
  );

  // ─── Slack ──────────────────────────────────────────────────────────────────

  app.post(
    "/slack/install",
    {
      config: { permission: ["create", "Integration"] },
      schema: {
        tags: ["integrations"],
        operationId: "startSlackInstall",
        description:
          'A Slack "Add to Slack" URL for this organization. Open it in the browser; Slack sends the admin back to /integrations/slack/oauth/callback, which stores the workspace and returns to the web app.',
        response: { 200: z.object({ url: z.string() }), 503: ErrorResponse, ...errors },
      },
    },
    async (req) => {
      if (!s.slack) throw new HttpError(503, "Slack isn't configured on this server");
      if (req.principal.kind !== "user")
        throw new Error("unreachable: API keys can't manage integrations");
      const state = s.secrets.sign(
        { orgId: req.orgId, userId: req.principal.userId },
        SLACK_STATE_TTL_MS,
      );
      return { url: s.slack.client.installUrl(slackRedirectUri(s.publicApiUrl), state) };
    },
  );

  app.get(
    "/:id/slack-channels",
    {
      schema: {
        tags: ["integrations"],
        operationId: "listSlackChannels",
        description: "Public channels in a connected Slack workspace, to pick a destination.",
        params: IdParams,
        response: {
          200: z.object({ data: z.array(z.object({ id: z.string(), name: z.string() })) }),
          502: ErrorResponse,
          503: ErrorResponse,
          ...errors,
        },
      },
    },
    async (req) => {
      if (!s.slack) throw new HttpError(503, "Slack isn't configured on this server");
      const row = await req.inOrg(async (tx) => {
        const [r] = await tx
          .select()
          .from(integrations)
          .where(
            and(
              eq(integrations.orgId, req.orgId),
              eq(integrations.id, req.params.id),
              eq(integrations.kind, "slack"),
            ),
          );
        return r;
      });
      if (!row?.secret) throw notFound("Slack workspace");
      try {
        return { data: await s.slack.client.listChannels(s.secrets.open(row.secret)) };
      } catch (err) {
        throw upstreamError(err);
      }
    },
  );

  app.delete(
    "/:id",
    {
      config: { permission: ["delete", "Integration"] },
      schema: {
        tags: ["integrations"],
        operationId: "deleteIntegration",
        description:
          "Disconnect a Slack workspace or Teams tenant. Its channels are removed too. (To remove the app from Slack itself, uninstall it there.)",
        params: IdParams,
        response: { 204: z.null(), ...errors },
      },
    },
    async (req, reply) => {
      const deleted = await req.inOrg((tx) =>
        tx
          .delete(integrations)
          .where(and(eq(integrations.orgId, req.orgId), eq(integrations.id, req.params.id)))
          .returning({ id: integrations.id }),
      );
      if (!deleted.length) throw notFound("Integration");
      return reply.code(204).send(null);
    },
  );

  // ─── Teams ──────────────────────────────────────────────────────────────────

  app.post(
    "/teams/link-code",
    {
      config: { permission: ["create", "Integration"] },
      schema: {
        tags: ["integrations"],
        operationId: "createTeamsLinkCode",
        description:
          "A one-time code that links a Teams channel to this organization: add the Tesseract bot to the channel and send it `link <code>`.",
        response: {
          201: z.object({ code: z.string(), expiresAt: IsoDate }),
          503: ErrorResponse,
          ...errors,
        },
      },
    },
    async (req, reply) => {
      if (!s.teams) throw new HttpError(503, "Teams isn't configured on this server");
      if (req.principal.kind !== "user")
        throw new Error("unreachable: API keys can't manage integrations");
      const code = generateLinkCode();
      const expiresAt = new Date(Date.now() + LINK_CODE_TTL_MS);
      // Not under RLS (looked up by hash from Teams), so plain db access.
      await opts.db.insert(integrationLinkCodes).values({
        orgId: req.orgId,
        kind: "teams",
        codeHash: hashLinkCode(code),
        createdBy: req.principal.userId,
        expiresAt,
      });
      return reply.code(201).send({ code, expiresAt });
    },
  );

  // ─── Channels ───────────────────────────────────────────────────────────────

  app.post(
    "/channels",
    {
      config: { permission: ["create", "Integration"] },
      schema: {
        tags: ["integrations"],
        operationId: "createNotificationChannel",
        description:
          "Route notifications to a Slack channel of a connected workspace, or to an email address. Teams channels are added by linking them from Teams.",
        body: CreateChannel,
        response: { 201: Channel, 503: ErrorResponse, ...errors },
      },
    },
    async (req, reply) => {
      const b = req.body;
      let target = b.target;
      let integrationId: string | null = null;
      if (b.kind === "email") {
        const email = z.email().safeParse(target.toLowerCase());
        if (!email.success) throw badRequest("That isn't a valid email address");
        if (!s.email) throw new HttpError(503, "Email isn't configured on this server");
        target = email.data;
      } else {
        if (!b.integrationId) throw badRequest("Pick a connected Slack workspace");
        if (!/^[CG][A-Z0-9]{6,}$/.test(target)) {
          throw badRequest("Slack channel ids look like C0123ABCD");
        }
        integrationId = b.integrationId;
      }
      const row = await req.inOrg(async (tx) => {
        if (integrationId) {
          const [i] = await tx
            .select({ id: integrations.id })
            .from(integrations)
            .where(
              and(
                eq(integrations.orgId, req.orgId),
                eq(integrations.id, integrationId),
                eq(integrations.kind, "slack"),
              ),
            );
          if (!i) throw notFound("Slack workspace");
        }
        const [c] = await tx
          .insert(notificationChannels)
          .values({
            orgId: req.orgId,
            kind: b.kind,
            integrationId,
            name: b.name ?? target,
            target,
            events: [...new Set(b.events)],
            minSeverity: b.minSeverity,
            enabled: b.enabled ?? true,
          })
          .returning();
        return c!;
      });
      return reply.code(201).send(channelDto(row, undefined));
    },
  );

  app.patch(
    "/channels/:id",
    {
      config: { permission: ["update", "Integration"] },
      schema: {
        tags: ["integrations"],
        operationId: "updateNotificationChannel",
        params: IdParams,
        body: ChannelSettings.partial(),
        response: { 200: Channel, ...errors },
      },
    },
    async (req) => {
      const { events, ...rest } = req.body;
      const row = await req.inOrg(async (tx) => {
        const [c] = await tx
          .update(notificationChannels)
          .set({ ...rest, ...(events ? { events: [...new Set(events)] } : {}) })
          .where(
            and(
              eq(notificationChannels.orgId, req.orgId),
              eq(notificationChannels.id, req.params.id),
            ),
          )
          .returning();
        return c;
      });
      if (!row) throw notFound("Channel");
      return channelDto(row, undefined);
    },
  );

  app.delete(
    "/channels/:id",
    {
      config: { permission: ["delete", "Integration"] },
      schema: {
        tags: ["integrations"],
        operationId: "deleteNotificationChannel",
        params: IdParams,
        response: { 204: z.null(), ...errors },
      },
    },
    async (req, reply) => {
      const deleted = await req.inOrg((tx) =>
        tx
          .delete(notificationChannels)
          .where(
            and(
              eq(notificationChannels.orgId, req.orgId),
              eq(notificationChannels.id, req.params.id),
            ),
          )
          .returning({ id: notificationChannels.id }),
      );
      if (!deleted.length) throw notFound("Channel");
      return reply.code(204).send(null);
    },
  );

  app.post(
    "/channels/:id/test",
    {
      config: { permission: ["update", "Integration"] },
      schema: {
        tags: ["integrations"],
        operationId: "testNotificationChannel",
        description: "Send a test message now and report whether it arrived.",
        params: IdParams,
        response: {
          200: z.object({ ok: z.literal(true) }),
          502: ErrorResponse,
          503: ErrorResponse,
          ...errors,
        },
      },
    },
    async (req) => {
      const found = await req.inOrg(async (tx) => {
        const [row] = await tx
          .select({ channel: notificationChannels, integration: integrations, org: organizations })
          .from(notificationChannels)
          .leftJoin(integrations, eq(integrations.id, notificationChannels.integrationId))
          .innerJoin(organizations, eq(organizations.id, notificationChannels.orgId))
          .where(
            and(
              eq(notificationChannels.orgId, req.orgId),
              eq(notificationChannels.id, req.params.id),
            ),
          );
        return row;
      });
      if (!found) throw notFound("Channel");
      const { channel, integration, org } = found;
      try {
        await deliver(
          s,
          targetFor(s, channel, integration),
          testNotice({ appUrl: s.webAppUrl, orgName: org.name, channelName: channel.name }),
        );
      } catch (err) {
        if (err instanceof NotConfiguredError) throw new HttpError(503, err.message);
        throw upstreamError(err);
      }
      return { ok: true as const };
    },
  );
};

export const slackRedirectUri = (publicApiUrl: string) =>
  `${publicApiUrl}/integrations/slack/oauth/callback`;

const SLACK_HINTS: Record<string, string> = {
  channel_not_found:
    "Slack can't find that channel. For a private channel, invite the Tesseract app to it first.",
  not_in_channel: "Invite the Tesseract app to that channel first.",
  is_archived: "That channel is archived.",
  invalid_auth: "The workspace connection is no longer valid. Reconnect Slack.",
  token_revoked: "The app was removed from Slack. Reconnect Slack.",
  account_inactive: "The app was removed from Slack. Reconnect Slack.",
  missing_scope: "The Slack app lacks a permission. Reconnect Slack to grant it.",
};

/** Slack, Teams or email failures become 502, with a hint the admin can act on. */
function upstreamError(err: unknown) {
  if (err instanceof SlackApiError) {
    return new HttpError(502, SLACK_HINTS[err.code] ?? `Slack said: ${err.code}`);
  }
  return new HttpError(502, err instanceof Error ? err.message : String(err));
}
