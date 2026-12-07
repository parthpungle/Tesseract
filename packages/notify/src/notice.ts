/**
 * Channel-agnostic notification content. The dispatcher loads rows, builds a
 * Notice here, and each transport renders it (Slack blocks, an Adaptive
 * Card, an email). Keeping the wording in one place means a message reads
 * the same everywhere and an updated card matches the original.
 */
import type {
  ActionStatus,
  ActionType,
  AnomalyType,
  NotificationEvent,
  ResourceType,
  Severity,
} from "@tesseract/shared";

export interface Notice {
  event: NotificationEvent | "test";
  severity: Severity | null;
  title: string;
  summary: string;
  fields: { label: string; value: string }[];
  link: { url: string; label: string };
  /** Set while an action waits for a decision: Slack and Teams show approve/reject. */
  approval?: { orgId: string; actionId: string };
  /** Small print, e.g. who decided and how. */
  context?: string;
}

export interface ResourceView {
  name: string | null;
  externalId: string;
  resourceType: ResourceType;
  region?: string | null;
}

export interface ActionView {
  id: string;
  actionType: ActionType;
  status: ActionStatus;
  policyReason: string | null;
  reversible: boolean;
  savingsMonthlyProjected: number | null;
  dryRun: boolean;
  details: Record<string, unknown>;
}

export interface Decision {
  /** Display name or email of the person who decided. */
  by: string | null;
  via: "web" | "slack" | "teams" | "api_key" | "system";
  note: string | null;
}

export const humanize = (s: string) => {
  const t = s.replace(/_/g, " ").toLowerCase();
  return t.charAt(0).toUpperCase() + t.slice(1);
};

const USD = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 2,
});
export const money = (n: number) => USD.format(n);

const resourceLabel = (r: ResourceView) => r.name ?? r.externalId;

const base = (appUrl: string) => appUrl.replace(/\/$/, "");

const VIA: Record<Decision["via"], string> = {
  web: "in Tesseract",
  slack: "from Slack",
  teams: "from Teams",
  api_key: "with an API key",
  system: "automatically",
};

const ACTION_TITLE: Partial<Record<ActionStatus, string>> = {
  pending_approval: "Approval needed",
  approved: "Approved",
  executing: "Running",
  success: "Done",
  failed: "Failed",
  rejected: "Rejected",
  expired: "Expired",
  rolled_back: "Rolled back",
  dry_run: "Dry run",
};

export function anomalyNotice(opts: {
  appUrl: string;
  anomaly: {
    id: string;
    anomalyType: AnomalyType;
    severity: Severity;
    score: number;
    description: string | null;
    explanation: { headline: string; whatHappened: string; impact: string } | null;
  };
  resource: ResourceView;
}): Notice {
  const { anomaly: a, resource: r } = opts;
  return {
    event: "anomaly",
    severity: a.severity,
    title: `${humanize(a.severity)} anomaly: ${humanize(a.anomalyType)} on ${resourceLabel(r)}`,
    summary:
      a.explanation?.whatHappened ?? a.description ?? `${humanize(a.anomalyType)} was detected.`,
    fields: [
      { label: "Resource", value: `${resourceLabel(r)} (${humanize(r.resourceType)})` },
      ...(r.region ? [{ label: "Region", value: r.region }] : []),
      { label: "Confidence", value: `${Math.round(a.score * 100)}%` },
      ...(a.explanation?.impact ? [{ label: "Impact", value: a.explanation.impact }] : []),
    ],
    link: { url: `${base(opts.appUrl)}/anomalies?id=${a.id}`, label: "Open in Tesseract" },
  };
}

/**
 * An action at its current status. While it is pending the notice carries
 * the approve/reject buttons; afterwards the same card is updated in place.
 */
export function actionNotice(opts: {
  appUrl: string;
  orgId: string;
  action: ActionView;
  resource: ResourceView;
  severity: Severity | null;
  decision?: Decision | null;
  message?: string | null;
}): Notice {
  const { action: a, resource: r, decision } = opts;
  const pending = a.status === "pending_approval";
  const what = `${humanize(a.actionType)} on ${resourceLabel(r)}`;
  const savings = a.savingsMonthlyProjected ?? 0;

  // Who decided, kept on the card through execution and rollback.
  let context: string | undefined;
  if (a.status === "expired") {
    context = "No decision within the approval window";
  } else if (decision && !pending) {
    const verb = a.status === "rejected" ? "Rejected" : "Approved";
    const note = decision.note ? `: “${decision.note}”` : "";
    context =
      decision.via === "system"
        ? `${verb} automatically by policy`
        : `${verb} by ${decision.by ?? "someone"} ${VIA[decision.via]}${note}`;
  }

  return {
    event: pending ? "approval" : "action_result",
    severity: opts.severity,
    title: `${ACTION_TITLE[a.status] ?? humanize(a.status)}: ${what}`,
    summary: pending
      ? (a.policyReason ?? "This action needs a person to approve it.")
      : (opts.message ?? statusSentence(a.status, what)),
    fields: [
      { label: "Resource", value: `${resourceLabel(r)} (${humanize(r.resourceType)})` },
      ...(savings > 0 ? [{ label: "Saves", value: `${money(savings)}/month` }] : []),
      { label: "Reversible", value: a.reversible ? "Yes, can be rolled back" : "No" },
      ...(a.dryRun ? [{ label: "Mode", value: "Dry run: nothing changes in the cloud" }] : []),
    ],
    link: { url: `${base(opts.appUrl)}/actions?id=${a.id}`, label: "Open in Tesseract" },
    ...(pending ? { approval: { orgId: opts.orgId, actionId: a.id } } : {}),
    ...(context ? { context } : {}),
  };
}

function statusSentence(status: ActionStatus, what: string): string {
  switch (status) {
    case "approved":
      return `${what} is approved and queued to run.`;
    case "executing":
      return `${what} is running.`;
    case "success":
      return `${what} finished.`;
    case "failed":
      return `${what} failed. Nothing further will be tried automatically.`;
    case "rejected":
      return `${what} was rejected and will not run.`;
    case "expired":
      return `${what} expired without a decision and will not run.`;
    case "rolled_back":
      return `${what} was undone.`;
    default:
      return `${what}: ${humanize(status)}.`;
  }
}

/** Budget alerts map to a severity so channels can filter them like anomalies. */
export function budgetSeverity(threshold: number): Severity {
  if (threshold >= 100) return "critical";
  if (threshold >= 90) return "high";
  if (threshold >= 75) return "medium";
  return "low";
}

export function budgetNotice(opts: {
  appUrl: string;
  budget: {
    name: string;
    threshold: number;
    percentUsed: number;
    currentSpend: number;
    monthlyLimit: number;
  };
}): Notice {
  const b = opts.budget;
  const over = b.percentUsed >= 100;
  return {
    event: "budget",
    severity: budgetSeverity(b.threshold),
    title: over
      ? `Budget exceeded: ${b.name}`
      : `Budget alert: ${b.name} passed ${b.threshold}%`,
    summary: `Projected monthly spend is ${money(b.currentSpend)} of ${money(b.monthlyLimit)} (${b.percentUsed.toFixed(0)}%).`,
    fields: [
      { label: "Projected", value: money(b.currentSpend) },
      { label: "Limit", value: money(b.monthlyLimit) },
      { label: "Used", value: `${b.percentUsed.toFixed(1)}%` },
    ],
    link: { url: `${base(opts.appUrl)}/budgets`, label: "Open budgets" },
  };
}

export function testNotice(opts: { appUrl: string; orgName: string; channelName: string }): Notice {
  return {
    event: "test",
    severity: null,
    title: "Tesseract test message",
    summary: `Notifications for ${opts.orgName} will arrive here (${opts.channelName}).`,
    fields: [],
    link: { url: `${base(opts.appUrl)}/settings?tab=integrations`, label: "Notification settings" },
  };
}
