/**
 * CloudSnip Postgres schema (Drizzle ORM).
 *
 * - Every tenant-owned table carries `org_id`; Row-Level Security policies
 *   (see drizzle/*_timescale_rls.sql) restrict rows to `app.current_org_id`.
 * - `metrics` and `cost_samples` are time-series tables. When the
 *   TimescaleDB extension is available they become hypertables with a
 *   30-day retention policy on metrics and hourly/daily cost rollups.
 *   They deliberately have no primary key or foreign keys so they can be
 *   hypertables and so bulk ingest stays cheap.
 */
import {
  ActionStatus,
  ActionType,
  AnomalyType,
  CloudProvider,
  CostClassification,
  MemberRole,
  NotificationEvent,
  NotificationKind,
  ResourceType,
  Severity,
  SimulationTrigger,
  WorkloadProfile,
} from "@cloudsnip/shared";
import { sql } from "drizzle-orm";
import {
  boolean,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

// ─── Enums (single source of truth: @cloudsnip/shared) ────────────────────────

/** zod 4 exposes enum options as an array; Drizzle wants a non-empty tuple. */
const values = <T extends string>(e: { options: readonly T[] }) =>
  e.options as unknown as [T, ...T[]];

export const cloudProviderEnum = pgEnum("cloud_provider", values(CloudProvider));
export const resourceTypeEnum = pgEnum("resource_type", values(ResourceType));
export const severityEnum = pgEnum("severity", values(Severity));
export const anomalyTypeEnum = pgEnum("anomaly_type", values(AnomalyType));
export const actionTypeEnum = pgEnum("action_type", values(ActionType));
export const actionStatusEnum = pgEnum("action_status", values(ActionStatus));
export const workloadProfileEnum = pgEnum("workload_profile", values(WorkloadProfile));
export const costClassificationEnum = pgEnum("cost_classification", values(CostClassification));
export const memberRoleEnum = pgEnum("member_role", values(MemberRole));
export const simulationTriggerEnum = pgEnum("simulation_trigger", values(SimulationTrigger));
export const anomalyFeedbackEnum = pgEnum("anomaly_feedback", ["confirmed", "not_an_issue"]);
export const actorTypeEnum = pgEnum("actor_type", ["system", "user", "api_key", "slack", "teams"]);
export const notificationKindEnum = pgEnum("notification_kind", values(NotificationKind));
export const notificationEventEnum = pgEnum("notification_event", values(NotificationEvent));
export const integrationKindEnum = pgEnum("integration_kind", ["slack", "teams"]);
export const deliveryStatusEnum = pgEnum("delivery_status", ["sent", "failed"]);
export const detectionSourceEnum = pgEnum("detection_source", [
  "ml",
  "rules",
  "ml+rules",
  "legacy",
]);
export const pipelineRunStatusEnum = pgEnum("pipeline_run_status", [
  "running",
  "success",
  "failed",
]);

const id = () => uuid("id").primaryKey().defaultRandom();
const tsz = (name: string) => timestamp(name, { withTimezone: true });
const createdAt = () => tsz("created_at").notNull().defaultNow();
const orgId = () =>
  uuid("org_id")
    .notNull()
    .references(() => organizations.id, { onDelete: "cascade" });

// ─── Tenancy & identity ───────────────────────────────────────────────────────

export const organizations = pgTable("organizations", {
  id: id(),
  name: text("name").notNull(),
  slug: text("slug").notNull().unique(),
  createdAt: createdAt(),
});

export const users = pgTable("users", {
  id: id(),
  /** Subject id from the auth provider (WorkOS / Clerk). */
  authSubject: text("auth_subject").unique(),
  /** Stored lowercase; invites match on it. */
  email: text("email").notNull().unique(),
  name: text("name"),
  createdAt: createdAt(),
  lastSeenAt: tsz("last_seen_at"),
});

export const memberships = pgTable(
  "memberships",
  {
    orgId: orgId(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: memberRoleEnum("role").notNull().default("viewer"),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.userId] }), index("memberships_user_idx").on(t.userId)],
);

/**
 * Pending invitations. Only a SHA-256 of the token is stored; the token is
 * shown once to the admin who created it (phase 6 also emails it).
 *
 * Not under RLS: the invitee isn't a member yet, so acceptance finds the
 * invite by token hash before any organization is in scope.
 */
export const invites = pgTable(
  "invites",
  {
    id: id(),
    orgId: orgId(),
    /** Stored lowercase. */
    email: text("email").notNull(),
    role: memberRoleEnum("role").notNull().default("viewer"),
    tokenHash: text("token_hash").notNull().unique(),
    invitedBy: uuid("invited_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    expiresAt: tsz("expires_at").notNull(),
    acceptedAt: tsz("accepted_at"),
    acceptedBy: uuid("accepted_by").references(() => users.id, { onDelete: "set null" }),
    revokedAt: tsz("revoked_at"),
  },
  (t) => [index("invites_org_created_idx").on(t.orgId, t.createdAt.desc())],
);

/**
 * Organization API keys for scripts and integrations. A key reads
 * `csk_<prefix>_<secret>`: `prefix` finds the row, and only a SHA-256 of
 * the secret is stored.
 *
 * Not under RLS: a key-authenticated request has no organization in scope
 * until the key itself has been found.
 */
export const apiKeys = pgTable(
  "api_keys",
  {
    id: id(),
    orgId: orgId(),
    name: text("name").notNull(),
    prefix: text("prefix").notNull().unique(),
    secretHash: text("secret_hash").notNull(),
    role: memberRoleEnum("role").notNull().default("viewer"),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    expiresAt: tsz("expires_at"),
    lastUsedAt: tsz("last_used_at"),
    revokedAt: tsz("revoked_at"),
  },
  (t) => [index("api_keys_org_idx").on(t.orgId)],
);

export const cloudAccounts = pgTable(
  "cloud_accounts",
  {
    id: id(),
    orgId: orgId(),
    provider: cloudProviderEnum("provider").notNull(),
    /** GCP project id, AWS account id or Azure subscription id. */
    externalId: text("external_id").notNull(),
    displayName: text("display_name").notNull(),
    defaultRegion: text("default_region"),
    /** Reference to a secret (e.g. Secret Manager name), never the secret itself. */
    credentialsRef: text("credentials_ref"),
    enabled: boolean("enabled").notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("cloud_accounts_org_provider_ext_uq").on(t.orgId, t.provider, t.externalId)],
);

// ─── Inventory ────────────────────────────────────────────────────────────────

export const resources = pgTable(
  "resources",
  {
    id: id(),
    orgId: orgId(),
    cloudAccountId: uuid("cloud_account_id").references(() => cloudAccounts.id, {
      onDelete: "set null",
    }),
    externalId: text("external_id").notNull(),
    resourceType: resourceTypeEnum("resource_type").notNull(),
    name: text("name"),
    status: text("status"),
    region: text("region"),
    tags: jsonb("tags").$type<Record<string, string>>().notNull().default({}),
    hourlyCost: doublePrecision("hourly_cost").notNull().default(0),
    instanceType: text("instance_type"),
    workloadProfile: workloadProfileEnum("workload_profile"),
    classification: costClassificationEnum("classification"),
    predictedUsage: jsonb("predicted_usage").$type<{
      next24hAvgCpu?: number;
      next7dAvgCpu?: number;
      trend?: string;
      growthRate?: number;
    }>(),
    costContribution: doublePrecision("cost_contribution"),
    efficiencyScore: doublePrecision("efficiency_score"),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
    firstSeen: tsz("first_seen").notNull().defaultNow(),
    lastSeen: tsz("last_seen").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("resources_org_external_uq").on(t.orgId, t.externalId),
    index("resources_org_type_idx").on(t.orgId, t.resourceType),
    index("resources_org_classification_idx").on(t.orgId, t.classification),
  ],
);

// ─── Time series (hypertables when TimescaleDB is present) ────────────────────

export const metrics = pgTable(
  "metrics",
  {
    time: tsz("time").notNull(),
    orgId: uuid("org_id").notNull(),
    resourceId: uuid("resource_id").notNull(),
    metricName: text("metric_name").notNull(),
    value: doublePrecision("value").notNull(),
    unit: text("unit"),
  },
  (t) => [
    index("metrics_org_resource_metric_time_idx").on(
      t.orgId,
      t.resourceId,
      t.metricName,
      t.time.desc(),
    ),
    index("metrics_time_idx").on(t.time.desc()),
  ],
);

export const costSamples = pgTable(
  "cost_samples",
  {
    time: tsz("time").notNull(),
    orgId: uuid("org_id").notNull(),
    cloudAccountId: uuid("cloud_account_id"),
    service: text("service").notNull(),
    /**
     * NULL = service-level rollup (billing export / costsummaries).
     * Set = per-resource hourly cost estimate. Never sum the two kinds together.
     */
    resourceId: uuid("resource_id"),
    cost: doublePrecision("cost").notNull(),
    currency: text("currency").notNull().default("USD"),
    resourceCount: integer("resource_count").notNull().default(0),
  },
  (t) => [
    index("cost_samples_org_service_time_idx").on(t.orgId, t.service, t.time.desc()),
    index("cost_samples_org_resource_time_idx").on(t.orgId, t.resourceId, t.time.desc()),
  ],
);

// ─── Detection & remediation ──────────────────────────────────────────────────

export const anomalies = pgTable(
  "anomalies",
  {
    id: id(),
    orgId: orgId(),
    resourceId: uuid("resource_id")
      .notNull()
      .references(() => resources.id, { onDelete: "cascade" }),
    anomalyType: anomalyTypeEnum("anomaly_type").notNull(),
    severity: severityEnum("severity").notNull().default("medium"),
    score: doublePrecision("score").notNull(),
    metricSnapshot: jsonb("metric_snapshot").$type<Record<string, number>>().notNull().default({}),
    description: text("description"),
    explanation: jsonb("explanation").$type<{
      headline: string;
      whatHappened: string;
      whyItMatters: string;
      whatWeDid: string;
      impact: string;
      confidenceStatement: string;
    }>(),
    /** When the anomalous behaviour started in the data. detected_at − observed_at = detection latency. */
    observedAt: tsz("observed_at"),
    detectedAt: tsz("detected_at").notNull().defaultNow(),
    detectionSource: detectionSourceEnum("detection_source"),
    resolved: boolean("resolved").notNull().default(false),
    resolvedAt: tsz("resolved_at"),
    resolvedBy: text("resolved_by"),
    feedback: anomalyFeedbackEnum("feedback"),
  },
  (t) => [
    index("anomalies_org_detected_idx").on(t.orgId, t.detectedAt.desc()),
    index("anomalies_org_open_idx").on(t.orgId, t.severity).where(sql`${t.resolved} = false`),
    index("anomalies_resource_idx").on(t.resourceId),
  ],
);

export const actions = pgTable(
  "actions",
  {
    id: id(),
    orgId: orgId(),
    anomalyId: uuid("anomaly_id").references(() => anomalies.id, { onDelete: "set null" }),
    resourceId: uuid("resource_id")
      .notNull()
      .references(() => resources.id, { onDelete: "cascade" }),
    actionType: actionTypeEnum("action_type").notNull(),
    status: actionStatusEnum("status").notNull().default("pending"),
    policyReason: text("policy_reason"),
    reversible: boolean("reversible").notNull(),
    costBeforeHourly: doublePrecision("cost_before_hourly"),
    costAfterHourly: doublePrecision("cost_after_hourly"),
    savingsHourly: doublePrecision("savings_hourly"),
    savingsMonthlyProjected: doublePrecision("savings_monthly_projected"),
    /** Resource state captured before execution; input to rollback. */
    stateBefore: jsonb("state_before").$type<Record<string, unknown>>(),
    details: jsonb("details").$type<Record<string, unknown>>().notNull().default({}),
    dryRun: boolean("dry_run").notNull().default(false),
    /** Prevents the same remediation being queued twice by retried jobs. */
    idempotencyKey: text("idempotency_key"),
    requestedAt: tsz("requested_at").notNull().defaultNow(),
    decidedAt: tsz("decided_at"),
    decidedBy: uuid("decided_by").references(() => users.id, { onDelete: "set null" }),
    executedAt: tsz("executed_at"),
  },
  (t) => [
    uniqueIndex("actions_org_idempotency_uq").on(t.orgId, t.idempotencyKey),
    index("actions_org_requested_idx").on(t.orgId, t.requestedAt.desc()),
    index("actions_org_pending_idx").on(t.orgId).where(sql`${t.status} = 'pending_approval'`),
    index("actions_resource_idx").on(t.resourceId),
  ],
);

/** Append-only audit trail of every status change on an action. */
export const actionEvents = pgTable(
  "action_events",
  {
    id: id(),
    orgId: orgId(),
    actionId: uuid("action_id")
      .notNull()
      .references(() => actions.id, { onDelete: "cascade" }),
    at: tsz("at").notNull().defaultNow(),
    fromStatus: actionStatusEnum("from_status"),
    toStatus: actionStatusEnum("to_status").notNull(),
    actorType: actorTypeEnum("actor_type").notNull(),
    actorUserId: uuid("actor_user_id").references(() => users.id, { onDelete: "set null" }),
    actorApiKeyId: uuid("actor_api_key_id").references(() => apiKeys.id, {
      onDelete: "set null",
    }),
    note: text("note"),
  },
  (t) => [index("action_events_action_idx").on(t.actionId, t.at)],
);

// ─── Governance ───────────────────────────────────────────────────────────────

export const budgets = pgTable(
  "budgets",
  {
    id: id(),
    orgId: orgId(),
    name: text("name").notNull(),
    /** Null = applies to all resource types. */
    resourceType: resourceTypeEnum("resource_type"),
    monthlyLimit: doublePrecision("monthly_limit").notNull(),
    alertThresholds: integer("alert_thresholds").array().notNull().default(sql`ARRAY[50, 80, 100]`),
    currentSpend: doublePrecision("current_spend").notNull().default(0),
    alertsSent: integer("alerts_sent").array().notNull().default(sql`ARRAY[]::integer[]`),
    lastChecked: tsz("last_checked"),
    createdAt: createdAt(),
  },
  (t) => [index("budgets_org_idx").on(t.orgId)],
);

export const policies = pgTable(
  "policies",
  {
    id: id(),
    orgId: orgId(),
    name: text("name").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    /** Resources whose tags contain any of these key/value pairs are never auto-actioned. */
    protectedTags: jsonb("protected_tags").$type<Record<string, string>>().notNull().default({}),
    /** Action types allowed to run without approval. */
    autoApproveActions: actionTypeEnum("auto_approve_actions")
      .array()
      .notNull()
      .default(sql`ARRAY[]::action_type[]`),
    minAutoConfidence: doublePrecision("min_auto_confidence").notNull().default(0.9),
    createdAt: createdAt(),
  },
  (t) => [index("policies_org_idx").on(t.orgId)],
);

/**
 * A workspace connected to an organization. Slack: one row per installed
 * workspace (team id), holding the bot token encrypted with SECRETS_KEY.
 * Teams: one row per Microsoft tenant; the bot's own credentials are
 * server-wide, so there is no secret.
 */
export const integrations = pgTable(
  "integrations",
  {
    id: id(),
    orgId: orgId(),
    kind: integrationKindEnum("kind").notNull(),
    /** Slack team id or Microsoft tenant id. */
    externalId: text("external_id").notNull(),
    /** Workspace or tenant display name. */
    name: text("name").notNull(),
    /** Encrypted credential (see @cloudsnip/notify sealSecret). Never returned by the API. */
    secret: text("secret"),
    config: jsonb("config").$type<Record<string, unknown>>().notNull().default({}),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("integrations_org_kind_external_idx").on(t.orgId, t.kind, t.externalId)],
);

/**
 * Routing rules: which events go where. Slack/Teams channels belong to an
 * integration; email channels need none (the server's email provider sends).
 */
export const notificationChannels = pgTable(
  "notification_channels",
  {
    id: id(),
    orgId: orgId(),
    kind: notificationKindEnum("kind").notNull(),
    integrationId: uuid("integration_id").references(() => integrations.id, {
      onDelete: "cascade",
    }),
    name: text("name").notNull(),
    /** Slack channel id, Teams conversation id, or email address. */
    target: text("target").notNull(),
    /** Teams: { serviceUrl, tenantId }. */
    config: jsonb("config").$type<Record<string, unknown>>().notNull().default({}),
    events: notificationEventEnum("events")
      .array()
      .notNull()
      .default(sql`ARRAY['anomaly','approval','action_result','budget']::notification_event[]`),
    /** Anomalies and approvals below this severity are not sent. */
    minSeverity: severityEnum("min_severity").notNull().default("medium"),
    enabled: boolean("enabled").notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => [index("notification_channels_org_idx").on(t.orgId)],
);

/**
 * Messages sent, so a Slack/Teams approval card can be updated in place
 * when the action is decided elsewhere or finishes.
 */
export const notificationDeliveries = pgTable(
  "notification_deliveries",
  {
    id: id(),
    orgId: orgId(),
    channelId: uuid("channel_id")
      .notNull()
      .references(() => notificationChannels.id, { onDelete: "cascade" }),
    event: notificationEventEnum("event").notNull(),
    /** The action, anomaly or budget the message is about. */
    subjectId: uuid("subject_id").notNull(),
    /** Slack message ts, Teams activity id or email provider id. */
    externalRef: text("external_ref"),
    status: deliveryStatusEnum("status").notNull(),
    error: text("error"),
    createdAt: createdAt(),
    updatedAt: tsz("updated_at"),
  },
  (t) => [
    index("notification_deliveries_subject_idx").on(t.orgId, t.subjectId),
    index("notification_deliveries_channel_created_idx").on(t.channelId, t.createdAt.desc()),
  ],
);

/**
 * Short-lived codes that link a Teams channel to an organization: an admin
 * creates one in CloudSnip and sends it to the bot in that channel.
 *
 * Not under RLS: the bot finds the code by hash before any organization is
 * in scope (same reasoning as invites).
 */
export const integrationLinkCodes = pgTable("integration_link_codes", {
  id: id(),
  orgId: orgId(),
  kind: integrationKindEnum("kind").notNull(),
  codeHash: text("code_hash").notNull().unique(),
  createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: createdAt(),
  expiresAt: tsz("expires_at").notNull(),
  usedAt: tsz("used_at"),
});

export const simulationEvents = pgTable(
  "simulation_events",
  {
    id: id(),
    orgId: orgId(),
    scenario: text("scenario").notNull(),
    resourceExternalId: text("resource_external_id").notNull(),
    resourceName: text("resource_name"),
    injectedPoints: integer("injected_points").notNull().default(0),
    cloudActionTaken: boolean("cloud_action_taken").notNull().default(false),
    description: text("description").notNull(),
    triggeredBy: simulationTriggerEnum("triggered_by").notNull().default("auto"),
    triggeredAt: tsz("triggered_at").notNull().defaultNow(),
  },
  (t) => [index("simulation_events_org_time_idx").on(t.orgId, t.triggeredAt.desc())],
);

/** One row per worker job run (collect, detect, remediate, …). Feeds pipeline status. */
export const pipelineRuns = pgTable(
  "pipeline_runs",
  {
    id: id(),
    orgId: orgId(),
    cloudAccountId: uuid("cloud_account_id").references(() => cloudAccounts.id, {
      onDelete: "set null",
    }),
    kind: text("kind").notNull(),
    status: pipelineRunStatusEnum("status").notNull().default("running"),
    startedAt: tsz("started_at").notNull().defaultNow(),
    finishedAt: tsz("finished_at"),
    durationMs: integer("duration_ms"),
    stats: jsonb("stats").$type<Record<string, number>>().notNull().default({}),
    error: text("error"),
  },
  (t) => [index("pipeline_runs_org_kind_started_idx").on(t.orgId, t.kind, t.startedAt.desc())],
);

/** Tables protected by Row-Level Security on `org_id`. */
export const TENANT_TABLES = [
  "cloud_accounts",
  "resources",
  "metrics",
  "cost_samples",
  "anomalies",
  "actions",
  "action_events",
  "budgets",
  "policies",
  "notification_channels",
  "integrations",
  "notification_deliveries",
  "simulation_events",
  "pipeline_runs",
] as const;
