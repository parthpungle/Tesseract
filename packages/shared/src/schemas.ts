import { z } from "zod";
import {
  ActionStatus,
  ActionType,
  AnomalyType,
  CloudProvider,
  CostClassification,
  MemberRole,
  ResourceType,
  Severity,
  SimulationTrigger,
  WorkloadProfile,
} from "./enums";

/**
 * API contract schemas shared by the API (request/response validation)
 * and the web app (typed client, forms). Field names are camelCase;
 * the database layer maps them to snake_case columns.
 */

const Id = z.uuid();
const Timestamp = z.coerce.date();
const Money = z.number().finite();
const Labels = z.record(z.string(), z.string());

export const Organization = z.object({
  id: Id,
  name: z.string().min(1).max(200),
  slug: z
    .string()
    .regex(/^[a-z0-9-]+$/)
    .max(64),
  createdAt: Timestamp,
});
export type Organization = z.infer<typeof Organization>;

export const Membership = z.object({
  orgId: Id,
  userId: Id,
  role: MemberRole,
});
export type Membership = z.infer<typeof Membership>;

export const CloudAccount = z.object({
  id: Id,
  orgId: Id,
  provider: CloudProvider,
  /** GCP project id, AWS account id or Azure subscription id. */
  externalId: z.string().min(1),
  displayName: z.string().min(1),
  defaultRegion: z.string().optional(),
  enabled: z.boolean(),
  createdAt: Timestamp,
});
export type CloudAccount = z.infer<typeof CloudAccount>;

export const PredictedUsage = z.object({
  next24hAvgCpu: z.number().optional(),
  next7dAvgCpu: z.number().optional(),
  trend: z.string().optional(),
  growthRate: z.number().optional(),
});
export type PredictedUsage = z.infer<typeof PredictedUsage>;

export const Resource = z.object({
  id: Id,
  orgId: Id,
  cloudAccountId: Id.nullable(),
  /** Provider's own identifier, e.g. a GCE instance id. Unique per org. */
  externalId: z.string().min(1),
  resourceType: ResourceType,
  name: z.string().nullable(),
  /** Provider status string, e.g. RUNNING, STOPPED, unattached. */
  status: z.string().nullable(),
  region: z.string().nullable(),
  tags: Labels,
  hourlyCost: Money.nonnegative(),
  instanceType: z.string().nullable(),
  workloadProfile: WorkloadProfile.nullable(),
  classification: CostClassification.nullable(),
  predictedUsage: PredictedUsage.nullable(),
  costContribution: z.number().min(0).max(1).nullable(),
  efficiencyScore: z.number().min(0).max(1).nullable(),
  metadata: z.record(z.string(), z.unknown()),
  firstSeen: Timestamp,
  lastSeen: Timestamp,
});
export type Resource = z.infer<typeof Resource>;

export const MetricSample = z.object({
  time: Timestamp,
  orgId: Id,
  resourceId: Id,
  metricName: z.string().min(1),
  value: z.number().finite(),
  unit: z.string().nullable(),
});
export type MetricSample = z.infer<typeof MetricSample>;

export const CostSample = z.object({
  time: Timestamp,
  orgId: Id,
  service: z.string().min(1),
  resourceId: Id.nullable(),
  cost: Money,
  currency: z.string().length(3),
  resourceCount: z.number().int().nonnegative(),
});
export type CostSample = z.infer<typeof CostSample>;

/** Plain-language explanation produced for every anomaly (objective 3). */
export const AnomalyExplanation = z.object({
  headline: z.string(),
  whatHappened: z.string(),
  whyItMatters: z.string(),
  whatWeDid: z.string(),
  impact: z.string(),
  confidenceStatement: z.string(),
});
export type AnomalyExplanation = z.infer<typeof AnomalyExplanation>;

export const Anomaly = z.object({
  id: Id,
  orgId: Id,
  resourceId: Id,
  anomalyType: AnomalyType,
  severity: Severity,
  /** 0..1 — higher is more anomalous. */
  score: z.number().min(0).max(1),
  metricSnapshot: z.record(z.string(), z.number()),
  description: z.string().nullable(),
  explanation: AnomalyExplanation.nullable(),
  detectedAt: Timestamp,
  resolved: z.boolean(),
  resolvedAt: Timestamp.nullable(),
  resolvedBy: z.string().nullable(),
  /** User feedback for false-positive tracking. */
  feedback: z.enum(["confirmed", "not_an_issue"]).nullable(),
});
export type Anomaly = z.infer<typeof Anomaly>;

export const Action = z.object({
  id: Id,
  orgId: Id,
  anomalyId: Id.nullable(),
  resourceId: Id,
  actionType: ActionType,
  status: ActionStatus,
  /** Why this action needs approval (or why it was auto-executed). */
  policyReason: z.string().nullable(),
  reversible: z.boolean(),
  costBeforeHourly: Money.nullable(),
  costAfterHourly: Money.nullable(),
  savingsHourly: Money.nullable(),
  savingsMonthlyProjected: Money.nullable(),
  /** Resource state captured before execution, used for rollback. */
  stateBefore: z.record(z.string(), z.unknown()).nullable(),
  details: z.record(z.string(), z.unknown()),
  dryRun: z.boolean(),
  requestedAt: Timestamp,
  decidedAt: Timestamp.nullable(),
  decidedBy: Id.nullable(),
  executedAt: Timestamp.nullable(),
});
export type Action = z.infer<typeof Action>;

export const BudgetInput = z
  .object({
    name: z.string().min(1).max(200),
    /** null = all resource types. */
    resourceType: ResourceType.nullable(),
    monthlyLimit: Money.positive(),
    alertThresholds: z.array(z.number().int().min(1).max(200)).min(1).default([50, 80, 100]),
  })
  .refine((b) => new Set(b.alertThresholds).size === b.alertThresholds.length, {
    message: "alertThresholds must be unique",
    path: ["alertThresholds"],
  });
export type BudgetInput = z.infer<typeof BudgetInput>;

export const Budget = z.object({
  id: Id,
  orgId: Id,
  name: z.string(),
  resourceType: ResourceType.nullable(),
  monthlyLimit: Money,
  alertThresholds: z.array(z.number().int()),
  currentSpend: Money,
  alertsSent: z.array(z.number().int()),
  lastChecked: Timestamp.nullable(),
  createdAt: Timestamp,
});
export type Budget = z.infer<typeof Budget>;

/**
 * Guardrail policy. Evaluated before any automated action (phase 3).
 * A resource whose tags match `protectedTags` is never auto-actioned.
 */
export const Policy = z.object({
  id: Id,
  orgId: Id,
  name: z.string().min(1),
  enabled: z.boolean(),
  protectedTags: Labels,
  /** Action types that may run without approval. Empty = everything needs approval. */
  autoApproveActions: z.array(ActionType),
  /** Minimum anomaly score (0..1) for automatic execution. */
  minAutoConfidence: z.number().min(0).max(1),
  createdAt: Timestamp,
});
export type Policy = z.infer<typeof Policy>;

export const SimulationEvent = z.object({
  id: Id,
  orgId: Id,
  scenario: z.string().min(1),
  resourceExternalId: z.string(),
  resourceName: z.string().nullable(),
  injectedPoints: z.number().int().nonnegative(),
  cloudActionTaken: z.boolean(),
  description: z.string(),
  triggeredBy: SimulationTrigger,
  triggeredAt: Timestamp,
});
export type SimulationEvent = z.infer<typeof SimulationEvent>;
