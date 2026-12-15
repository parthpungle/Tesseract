/**
 * Endpoints Slack and Microsoft call. They sit outside /api: no bearer
 * token, each request is authenticated by the platform instead.
 *
 *   GET  /integrations/slack/oauth/callback  end of "Add to Slack" (signed state)
 *   POST /integrations/slack/interactions    button clicks (signing secret)
 *   POST /integrations/teams/messages        bot messages and card actions (Bot Framework JWT)
 *
 * A button click names an organization and an action. Before deciding, the
 * workspace (Slack) or channel (Teams) must be connected to that
 * organization, and the person who clicked must be a member, matched by
 * email, whose role may decide actions. Decisions are recorded with actor
 * type slack/teams and the member's user id.
 */
import {
  type Database,
  integrationLinkCodes,
  integrations,
  memberships,
  notificationChannels,
  organizations,
  withOrg,
} from "@tesseract/db";
import {
  conversationOf,
  hashLinkCode,
  linkCodeFrom,
  messageInvokeResponse,
  parseSlackInteraction,
  parseTeamsDecision,
  TeamsActivity,
  verifySlackSignature,
} from "@tesseract/notify";
import { and, eq, gt, isNull } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { afterDecision, type DecisionActor, decideAction, memberByEmail } from "../lib/decide";
import { HttpError } from "../lib/http-errors";
import { slackRedirectUri } from "./integrations";

const hidden = { hide: true } as const;

export const integrationHooks: FastifyPluginAsyncZod<{ db: Database }> = async (app, opts) => {
  const s = app.notify;
  const { db } = opts;

  // Slack signs the exact bytes it sent, so keep form bodies as raw strings here.
  app.addContentTypeParser(
    "application/x-www-form-urlencoded",
    { parseAs: "string", bodyLimit: 1_048_576 },
    (_req, body, done) => done(null, body),
  );

  /**
   * Decide on behalf of whoever clicked. Returns a message for them when
   * the click can't be honoured, or null when the decision was recorded.
   */
  async function decideAs(
    via: "slack" | "teams",
    orgId: string,
    actionId: string,
    decision: "approve" | "reject",
    email: string | null,
  ): Promise<string | null> {
    if (!email) {
      return `Tesseract can't see your ${via === "slack" ? "Slack" : "Teams"} email address, so it can't check your role. Decide in Tesseract instead.`;
    }
    const member = await memberByEmail(db, orgId, email);
    if (!member) {
      return `${email} isn't a member of this Tesseract organization. Ask an admin to invite you.`;
    }
    if (!member.canDecide) {
      return `Approving and rejecting needs the approver or admin role in Tesseract (you are ${member.role}).`;
    }
    const to = decision === "approve" ? "approved" : "rejected";
    const actor: DecisionActor = { type: via, userId: member.userId };
    try {
      await withOrg(db, orgId, (tx) => decideAction(tx, orgId, actionId, to, null, actor));
    } catch (err) {
      if (err instanceof HttpError && err.statusCode === 409) {
        // Someone else got there first; make sure the card shows it.
        await app.jobs?.notify(orgId, { kind: "action", actionId });
        const status = (err.details as { status?: string } | undefined)?.status ?? "decided";
        return `Too late: this action is already ${status.replace(/_/g, " ")}.`;
      }
      if (err instanceof HttpError && err.statusCode === 404) {
        return "That action no longer exists.";
      }
      throw err;
    }
    await afterDecision(app.jobs, orgId, actionId, to);
    return null;
  }

  // ─── Slack ──────────────────────────────────────────────────────────────────

  app.get(
    "/slack/oauth/callback",
    {
      schema: {
        ...hidden,
        querystring: z.object({
          code: z.string().optional(),
          state: z.string().optional(),
          error: z.string().optional(),
        }),
      },
    },
    async (req, reply) => {
      const back = (result: "connected" | "cancelled" | "expired" | "error") =>
        reply.redirect(`${s.webAppUrl}/settings?tab=integrations&slack=${result}`);
      if (!s.slack) return reply.code(404).send({ message: "Slack isn't configured" });
      if (req.query.error) return back("cancelled");

      const state = req.query.state ? s.secrets.verify(req.query.state) : null;
      if (!state?.orgId || !state.userId || !req.query.code) return back("expired");
      const { orgId, userId } = state;

      // Still an admin of that organization?
      const [m] = await db
        .select({ role: memberships.role })
        .from(memberships)
        .where(and(eq(memberships.orgId, orgId), eq(memberships.userId, userId)));
      if (m?.role !== "admin") return back("error");

      let install: Awaited<ReturnType<typeof s.slack.client.exchangeCode>>;
      try {
        install = await s.slack.client.exchangeCode(
          req.query.code,
          slackRedirectUri(s.publicApiUrl),
        );
      } catch (err) {
        req.log.warn({ err: String(err) }, "Slack OAuth exchange failed");
        return back("error");
      }
      const secret = s.secrets.seal(install.botToken);
      await withOrg(db, orgId, (tx) =>
        tx
          .insert(integrations)
          .values({
            orgId,
            kind: "slack",
            externalId: install.teamId,
            name: install.teamName,
            secret,
            config: { botUserId: install.botUserId },
            createdBy: userId,
          })
          .onConflictDoUpdate({
            target: [integrations.orgId, integrations.kind, integrations.externalId],
            set: { name: install.teamName, secret, config: { botUserId: install.botUserId } },
          }),
      );
      req.log.info({ orgId, teamId: install.teamId }, "Slack workspace connected");
      return back("connected");
    },
  );

  app.post("/slack/interactions", { schema: hidden }, async (req, reply) => {
    if (!s.slack) return reply.code(404).send({ message: "Slack isn't configured" });
    const raw = typeof req.body === "string" ? req.body : "";
    const ok = verifySlackSignature({
      signingSecret: s.slack.signingSecret,
      timestamp: header(req.headers["x-slack-request-timestamp"]),
      signature: header(req.headers["x-slack-signature"]),
      rawBody: raw,
    });
    if (!ok) return reply.code(401).send({ message: "Invalid Slack signature" });

    const payload = new URLSearchParams(raw).get("payload");
    let click: ReturnType<typeof parseSlackInteraction>;
    try {
      click = payload ? parseSlackInteraction(payload) : null;
    } catch {
      return reply.code(400).send({ message: "Malformed interaction" });
    }
    // Link buttons and anything else: acknowledge and do nothing.
    if (!click) return reply.code(200).send();

    const slack = s.slack.client;
    const say = async (text: string) => {
      if (!click.responseUrl) return;
      await slack.respondEphemeral(click.responseUrl, text).catch((err) => {
        req.log.warn({ err: String(err) }, "Slack ephemeral reply failed");
      });
    };

    // The button must come from a workspace connected to the organization it names.
    const [integration] = await withOrg(db, click.orgId, (tx) =>
      tx
        .select()
        .from(integrations)
        .where(
          and(
            eq(integrations.orgId, click.orgId),
            eq(integrations.kind, "slack"),
            eq(integrations.externalId, click.teamId),
          ),
        ),
    );
    if (!integration?.secret) {
      await say("This Slack workspace isn't connected to that Tesseract organization.");
      return reply.code(200).send();
    }

    const token = s.secrets.open(integration.secret);
    const email = await slack.userEmail(token, click.slackUserId).catch(() => null);
    const problem = await decideAs("slack", click.orgId, click.actionId, click.decision, email);
    if (problem) await say(problem);
    return reply.code(200).send();
  });

  // ─── Teams ──────────────────────────────────────────────────────────────────

  app.post("/teams/messages", { schema: hidden }, async (req, reply) => {
    if (!s.teams) return reply.code(404).send({ message: "Teams isn't configured" });
    const parsed = TeamsActivity.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ message: "Not a Bot Framework activity" });
    const a = parsed.data;
    try {
      await s.teams.verify(req.headers.authorization, a.serviceUrl);
    } catch (err) {
      req.log.warn({ err: String(err) }, "rejected Teams request");
      return reply.code(401).send({ message: "Invalid Bot Framework token" });
    }
    const teams = s.teams.client;
    const conv = conversationOf(a);

    const decision = parseTeamsDecision(a);
    if (decision) {
      // Only cards posted to a channel linked to that organization count.
      const [channel] = await withOrg(db, decision.orgId, (tx) =>
        tx
          .select({ id: notificationChannels.id })
          .from(notificationChannels)
          .where(
            and(
              eq(notificationChannels.orgId, decision.orgId),
              eq(notificationChannels.kind, "teams"),
              eq(notificationChannels.target, conv.conversationId),
            ),
          ),
      );
      if (!channel) {
        return reply.send(
          messageInvokeResponse("This channel isn't linked to that Tesseract organization."),
        );
      }
      const email = await teams.memberEmail(conv, a.from.id).catch(() => null);
      const problem = await decideAs(
        "teams",
        decision.orgId,
        decision.actionId,
        decision.decision,
        email,
      );
      return reply.send(
        messageInvokeResponse(
          problem ??
            (decision.decision === "approve"
              ? "Approved. Tesseract is running it and will update this card."
              : "Rejected. It won't run."),
        ),
      );
    }

    if (a.type === "message") {
      const thread = { serviceUrl: a.serviceUrl, conversationId: a.conversation.id };
      const replyText = (text: string) =>
        teams.sendText(thread, text, a.id).catch((err) => {
          req.log.warn({ err: String(err) }, "Teams reply failed");
        });
      const code = linkCodeFrom(a.text);
      if (!code) {
        await replyText(
          "To send Tesseract alerts and approvals here, create a link code in Tesseract (Settings → Integrations → Teams) and send me `link <code>`.",
        );
        return reply.code(200).send();
      }
      const now = new Date();
      const [linked] = await db
        .update(integrationLinkCodes)
        .set({ usedAt: now })
        .where(
          and(
            eq(integrationLinkCodes.codeHash, hashLinkCode(code)),
            eq(integrationLinkCodes.kind, "teams"),
            isNull(integrationLinkCodes.usedAt),
            gt(integrationLinkCodes.expiresAt, now),
          ),
        )
        .returning();
      if (!linked) {
        await replyText("That code is invalid or has expired. Create a new one in Tesseract.");
        return reply.code(200).send();
      }
      const orgName = await linkTeamsChannel(db, linked.orgId, linked.createdBy, a, conv);
      await replyText(
        `Linked to **${orgName}**. Approval requests and alerts will be posted in this channel; choose which ones in Tesseract → Settings → Integrations.`,
      );
      return reply.code(200).send();
    }

    // conversationUpdate, installationUpdate, …: nothing to do.
    return reply.code(200).send();
  });
};

const header = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

async function linkTeamsChannel(
  db: Database,
  orgId: string,
  createdBy: string | null,
  a: TeamsActivity,
  conv: ReturnType<typeof conversationOf>,
) {
  return withOrg(db, orgId, async (tx) => {
    const [org] = await tx
      .select({ name: organizations.name })
      .from(organizations)
      .where(eq(organizations.id, orgId));
    const tenantId = conv.tenantId ?? "unknown-tenant";
    const [integration] = await tx
      .insert(integrations)
      .values({
        orgId,
        kind: "teams",
        externalId: tenantId,
        name: a.channelData?.team?.name ?? "Microsoft Teams",
        config: {},
        createdBy,
      })
      .onConflictDoUpdate({
        target: [integrations.orgId, integrations.kind, integrations.externalId],
        set: { name: a.channelData?.team?.name ?? "Microsoft Teams" },
      })
      .returning();
    const config = { serviceUrl: conv.serviceUrl, tenantId };
    const [existing] = await tx
      .select({ id: notificationChannels.id })
      .from(notificationChannels)
      .where(
        and(
          eq(notificationChannels.orgId, orgId),
          eq(notificationChannels.kind, "teams"),
          eq(notificationChannels.target, conv.conversationId),
        ),
      );
    if (existing) {
      await tx
        .update(notificationChannels)
        .set({ config, integrationId: integration!.id, name: conv.name })
        .where(eq(notificationChannels.id, existing.id));
    } else {
      await tx.insert(notificationChannels).values({
        orgId,
        kind: "teams",
        integrationId: integration!.id,
        name: conv.name,
        target: conv.conversationId,
        config,
      });
    }
    return org?.name ?? "your organization";
  });
}
