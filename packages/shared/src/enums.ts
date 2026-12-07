import { z } from "zod";

/** Cloud providers CloudSnip can collect from. Only GCP is implemented today. */
export const CloudProvider = z.enum(["gcp", "aws", "azure"]);
export type CloudProvider = z.infer<typeof CloudProvider>;

/** Kinds of resource the collectors inventory. */
export const ResourceType = z.enum(["compute", "cloud_function", "disk", "gcs", "cloud_sql"]);
export type ResourceType = z.infer<typeof ResourceType>;

export const Severity = z.enum(["low", "medium", "high", "critical"]);
export type Severity = z.infer<typeof Severity>;

/** Ordering helper: lower number = more severe. */
export const SEVERITY_RANK: Record<Severity, number> = {
  critical: 1,
  high: 2,
  medium: 3,
  low: 4,
};

export const AnomalyType = z.enum([
  "idle_instance",
  "runaway_function",
  "unused_volume",
  "untagged_resource",
  "traffic_spike",
  "cost_spike",
  "usage_anomaly",
]);
export type AnomalyType = z.infer<typeof AnomalyType>;

export const ActionType = z.enum([
  "stop_instance",
  "cap_instances",
  "delete_disk",
  "label_resource",
]);
export type ActionType = z.infer<typeof ActionType>;

/** Actions that can be undone by the rollback handlers. `delete_disk` is not. */
export const REVERSIBLE_ACTIONS: ReadonlySet<ActionType> = new Set([
  "stop_instance",
  "cap_instances",
  "label_resource",
]);

/**
 * Lifecycle of a remediation action.
 * pending_approval → approved → executing → success | failed
 * pending_approval → rejected | expired
 * success → rolled_back
 */
export const ActionStatus = z.enum([
  "pending",
  "pending_approval",
  "approved",
  "executing",
  "success",
  "failed",
  "rejected",
  "expired",
  "rolled_back",
  "dry_run",
]);
export type ActionStatus = z.infer<typeof ActionStatus>;

export const WorkloadProfile = z.enum(["idle", "stable", "high_load", "spiky"]);
export type WorkloadProfile = z.infer<typeof WorkloadProfile>;

export const CostClassification = z.enum([
  "CRITICAL_WASTE",
  "NECESSARY_EXPENSE",
  "EFFICIENT",
  "IGNORABLE",
]);
export type CostClassification = z.infer<typeof CostClassification>;

/** Roles used for authorization (CASL in phase 4). */
export const MemberRole = z.enum(["viewer", "approver", "admin"]);
export type MemberRole = z.infer<typeof MemberRole>;

export const SimulationTrigger = z.enum(["auto", "manual"]);
export type SimulationTrigger = z.infer<typeof SimulationTrigger>;

/** Where notifications go. Slack and Teams also carry approve/reject buttons. */
export const NotificationKind = z.enum(["slack", "teams", "email"]);
export type NotificationKind = z.infer<typeof NotificationKind>;

/**
 * What a notification channel subscribes to.
 * anomaly        a new anomaly at or above the channel's minimum severity
 * approval       an action waiting for approval (Slack/Teams get buttons)
 * action_result  an action ran, failed or was rolled back
 * budget         a budget crossed one of its alert thresholds
 */
export const NotificationEvent = z.enum(["anomaly", "approval", "action_result", "budget"]);
export type NotificationEvent = z.infer<typeof NotificationEvent>;
