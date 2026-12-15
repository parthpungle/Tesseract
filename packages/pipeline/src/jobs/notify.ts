/**
 * Notifications. Pipeline events (see notifyingPublisher) and API decisions
 * queue a `notify` job; this sends to every enabled channel whose rules
 * match, and keeps Slack/Teams approval cards current:
 *
 *  - anomaly       new anomaly ≥ the channel's minimum severity
 *  - approval      action waiting for a decision (with approve/reject buttons)
 *  - action_result an action succeeded, failed or was rolled back
 *  - budget        a budget threshold was crossed
 *
 * Action jobs carry only the id and render the action as it is now, so any
 * number of status changes converge on the right card. A Slack/Teams channel
 * that already has a message about the action gets that message updated
 * instead of a new one; email gets a new message for results.
 *
 * Each successful send is recorded in notification_deliveries before the
 * next channel is tried, so a retried job never sends twice.
 */
import {
  actionEvents,
  actions,
  anomalies,
  integrations,
  notificationChannels,
  notificationDeliveries,
  resources,
  type Tx,
  users,
} from "@tesseract/db";
import {
  actionNotice,
  anomalyNotice,
  budgetNotice,
  type ChannelTarget,
  type Decision,
  deliver,
  type Notice,
  type NotifyServices,
  redeliver,
} from "@tesseract/notify";
import {
  type ActionStatus,
  type NotificationEvent,
  SEVERITY_RANK,
  type Severity,
} from "@tesseract/shared";
import { and, desc, eq, inArray, isNull, or } from "drizzle-orm";
import type { Ctx } from "../context";
import type { RealtimeEvent, RealtimePublisher } from "../events";
import type { JobContext, JobQueue } from "../queue";

export type NotifyEvent =
  | { kind: "anomaly"; anomalyId: string }
  | { kind: "action"; actionId: string }
  | {
      kind: "budget";
      budgetId: string;
      name: string;
      threshold: number;
      percentUsed: number;
      currentSpend: number;
      monthlyLimit: number;
    };

/** Realtime events that also go to notification channels. */
export function notifyEventFor(e: RealtimeEvent): NotifyEvent | null {
  switch (e.type) {
    case "anomaly.detected":
      return { kind: "anomaly", anomalyId: e.data.anomalyId };
    case "action.pending":
    case "action.completed":
    case "action.updated":
      return { kind: "action", actionId: e.data.actionId };
    case "budget.alert":
      return { kind: "budget", ...e.data };
    default:
      return null;
  }
}

/** Publishes as before and also queues a notify job for events channels care about. */
export function notifyingPublisher(
  inner: RealtimePublisher,
  queue: JobQueue,
  onError: (err: unknown) => void,
): RealtimePublisher {
  return {
    publish(orgId, event) {
      inner.publish(orgId, event);
      const n = notifyEventFor(event);
      if (n)
        queue.add("notify", { orgId, event: n }, { attempts: 4, backoffMs: 10_000 }).catch(onError);
    },
  };
}

type Channel = typeof notificationChannels.$inferSelect;
type Integration = typeof integrations.$inferSelect;

/** Which new message, if any, an action's current status calls for. */
function eventForStatus(status: ActionStatus): NotificationEvent | null {
  if (status === "pending_approval") return "approval";
  if (status === "success" || status === "failed" || status === "rolled_back") {
    return "action_result";
  }
  return null;
}

const atLeast = (severity: Severity | null, min: Severity) =>
  severity === null || SEVERITY_RANK[severity] <= SEVERITY_RANK[min];

export function targetFor(
  s: NotifyServices,
  channel: Channel,
  integration: Integration | null,
): ChannelTarget {
  switch (channel.kind) {
    case "slack":
      if (!integration?.secret) throw new Error("Slack channel has no connected workspace");
      return {
        kind: "slack",
        channel: channel.target,
        botToken: s.secrets.open(integration.secret),
      };
    case "teams": {
      const serviceUrl = channel.config.serviceUrl;
      if (typeof serviceUrl !== "string") throw new Error("Teams channel has no service URL");
      return { kind: "teams", serviceUrl, conversationId: channel.target };
    }
    case "email":
      return { kind: "email", to: channel.target };
  }
}

async function loadChannels(tx: Tx, orgId: string) {
  return tx
    .select({ channel: notificationChannels, integration: integrations })
    .from(notificationChannels)
    .leftJoin(integrations, eq(integrations.id, notificationChannels.integrationId))
    .where(and(eq(notificationChannels.orgId, orgId), eq(notificationChannels.enabled, true)));
}

const errMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

export async function notify(ctx: Ctx, orgId: string, event: NotifyEvent, job: JobContext) {
  const s = ctx.notify;
  if (!s) return { skipped: 1 };

  const loaded = await ctx.inOrg(orgId, async (tx) => {
    const channels = await loadChannels(tx, orgId);
    if (channels.length === 0) return null;
    const subject = await loadSubject(tx, orgId, event, s);
    if (!subject) return null;
    const delivered = await tx
      .select()
      .from(notificationDeliveries)
      .where(
        and(
          eq(notificationDeliveries.orgId, orgId),
          eq(notificationDeliveries.subjectId, subject.id),
          eq(notificationDeliveries.status, "sent"),
        ),
      )
      .orderBy(desc(notificationDeliveries.createdAt));
    return { channels, subject, delivered };
  });
  if (!loaded) return { sent: 0, updated: 0, failed: 0 };
  const { channels, subject, delivered } = loaded;

  const counts = { sent: 0, updated: 0, failed: 0 };
  const failures: { channelId: string; event: NotificationEvent; error: string }[] = [];

  for (const { channel, integration } of channels) {
    const previous = delivered.filter((d) => d.channelId === channel.id);
    const live = channel.kind !== "email" ? previous.find((d) => d.externalRef) : undefined;

    let target: ChannelTarget;
    try {
      target = targetFor(s, channel, integration);
    } catch (err) {
      ctx.logger.warn(
        { channelId: channel.id, err: errMessage(err) },
        "notification channel unusable",
      );
      continue;
    }

    // An existing Slack/Teams message about this subject: update it in place.
    if (live && subject.updatable) {
      try {
        await redeliver(s, target, live.externalRef!, subject.notice);
        await ctx.inOrg(orgId, (tx) =>
          tx
            .update(notificationDeliveries)
            .set({ updatedAt: ctx.now() })
            .where(eq(notificationDeliveries.id, live.id)),
        );
        counts.updated++;
      } catch (err) {
        // Not retried: the next status change renders the card again.
        ctx.logger.warn(
          { channelId: channel.id, err: errMessage(err) },
          "notification update failed",
        );
      }
      continue;
    }

    const ev = subject.event;
    if (!ev || !channel.events.includes(ev) || !atLeast(subject.severity, channel.minSeverity)) {
      continue;
    }
    if (previous.some((d) => d.event === ev)) continue;

    try {
      const ref = await deliver(s, target, subject.notice);
      await ctx.inOrg(orgId, (tx) =>
        tx.insert(notificationDeliveries).values({
          orgId,
          channelId: channel.id,
          event: ev,
          subjectId: subject.id,
          externalRef: ref,
          status: "sent",
        }),
      );
      counts.sent++;
    } catch (err) {
      counts.failed++;
      failures.push({ channelId: channel.id, event: ev, error: errMessage(err) });
    }
  }

  if (failures.length) {
    // Retry the job for failed sends; channels that succeeded are skipped next time.
    if (job.attempt < job.maxAttempts) {
      throw new Error(`${failures.length} notification(s) failed: ${failures[0]!.error}`);
    }
    await ctx.inOrg(orgId, (tx) =>
      tx.insert(notificationDeliveries).values(
        failures.map((f) => ({
          orgId,
          channelId: f.channelId,
          event: f.event,
          subjectId: subject.id,
          status: "failed" as const,
          error: f.error.slice(0, 1000),
        })),
      ),
    );
    ctx.logger.warn({ orgId, failures }, "notifications failed");
  }
  return counts;
}

interface Subject {
  id: string;
  notice: Notice;
  /** The new message this calls for, if any. */
  event: NotificationEvent | null;
  severity: Severity | null;
  /** Whether earlier Slack/Teams messages about it should be updated. */
  updatable: boolean;
}

async function loadSubject(
  tx: Tx,
  orgId: string,
  event: NotifyEvent,
  s: NotifyServices,
): Promise<Subject | null> {
  const appUrl = s.webAppUrl;
  if (event.kind === "budget") {
    const notice = budgetNotice({ appUrl, budget: event });
    return {
      id: event.budgetId,
      notice,
      event: "budget",
      severity: notice.severity,
      updatable: false,
    };
  }

  if (event.kind === "anomaly") {
    const [row] = await tx
      .select({ anomaly: anomalies, resource: resources })
      .from(anomalies)
      .innerJoin(resources, eq(resources.id, anomalies.resourceId))
      .where(and(eq(anomalies.orgId, orgId), eq(anomalies.id, event.anomalyId)));
    if (!row) return null;
    return {
      id: row.anomaly.id,
      notice: anomalyNotice({ appUrl, anomaly: row.anomaly, resource: row.resource }),
      event: "anomaly",
      severity: row.anomaly.severity,
      updatable: false,
    };
  }

  const [row] = await tx
    .select({ action: actions, resource: resources })
    .from(actions)
    .innerJoin(resources, eq(resources.id, actions.resourceId))
    .where(and(eq(actions.orgId, orgId), eq(actions.id, event.actionId)));
  if (!row) return null;
  const a = row.action;
  const severity = (a.details.anomalySeverity as Severity | undefined) ?? null;
  const details = a.details as Record<string, unknown>;
  const message =
    a.status === "failed"
      ? (details.error as string | undefined)
      : a.status === "rolled_back"
        ? (details.rollbackMessage as string | undefined)
        : a.status === "success"
          ? (details.message as string | undefined)
          : undefined;
  return {
    id: a.id,
    notice: actionNotice({
      appUrl,
      orgId,
      action: a,
      resource: row.resource,
      severity,
      decision: await loadDecision(tx, orgId, a.id),
      message: message ?? null,
    }),
    event: eventForStatus(a.status),
    severity,
    updatable: true,
  };
}

const VIA = {
  user: "web",
  slack: "slack",
  teams: "teams",
  api_key: "api_key",
  system: "system",
} as const;

/** Who approved or rejected the action, from its audit trail. */
async function loadDecision(tx: Tx, orgId: string, actionId: string): Promise<Decision | null> {
  const [e] = await tx
    .select({
      actorType: actionEvents.actorType,
      note: actionEvents.note,
      name: users.name,
      email: users.email,
    })
    .from(actionEvents)
    .leftJoin(users, eq(users.id, actionEvents.actorUserId))
    .where(
      and(
        eq(actionEvents.orgId, orgId),
        eq(actionEvents.actionId, actionId),
        inArray(actionEvents.toStatus, ["approved", "rejected"]),
        // A decision, not an execution retry (executing → approved).
        or(isNull(actionEvents.fromStatus), eq(actionEvents.fromStatus, "pending_approval")),
      ),
    )
    .orderBy(desc(actionEvents.at))
    .limit(1);
  if (!e) return null;
  return {
    by: e.name ?? e.email ?? null,
    via: VIA[e.actorType],
    // System notes are policy reasons, already shown as the summary.
    note: e.actorType === "system" ? null : e.note,
  };
}
