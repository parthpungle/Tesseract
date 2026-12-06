/**
 * Policy / guardrail engine.
 *
 * Runs before any remediation and decides whether the action may run on its
 * own, needs a human approval, or must not run at all. Replaces the legacy
 * optimizer rule "auto-execute every high/critical anomaly", which deleted
 * disks and stopped production VMs without asking.
 *
 * Order of checks (first hard stop wins; every soft reason is collected):
 *   block    action doesn't fit the resource type
 *   block    resource is already in the target state
 *   block    resource carries a hard-protection tag (do-not-terminate=true)
 *   approval resource matches a policy's protected tags (e.g. env=production)
 *   approval resource runs in production (env=prod|production)
 *   approval the same action on this resource was rolled back recently
 *   approval service is growing (forecast growth over the threshold)
 *   approval action is irreversible (delete_disk) — and a snapshot is required
 *   approval action type isn't on every enabled policy's auto-approve list
 *   approval detection confidence is below the strictest policy threshold
 *   auto     otherwise
 *
 * Pure function: callers load the resource, anomaly and policies.
 */
import { type ActionType, REVERSIBLE_ACTIONS, type ResourceType } from "@cloudsnip/shared";

export type GuardrailVerdict = "auto" | "approval" | "block";

export interface GuardrailPolicy {
  name: string;
  enabled: boolean;
  protectedTags: Record<string, string>;
  autoApproveActions: readonly ActionType[];
  minAutoConfidence: number;
}

export interface GuardrailResource {
  resourceType: ResourceType;
  status: string | null;
  tags: Record<string, string>;
  /** Forecast growth, % per day (from the intelligence job). */
  growthRatePctPerDay?: number | null;
}

export interface GuardrailInput {
  actionType: ActionType;
  resource: GuardrailResource;
  /** Detection confidence, 0..1 (the anomaly score). */
  confidence: number;
  policies: readonly GuardrailPolicy[];
  /** When this action type was last rolled back on this resource, if ever. */
  lastRolledBackAt?: Date | null;
  /** Evaluation time, for the rollback cool-off. */
  now?: Date;
}

export type GuardrailCheck =
  | "resource_type_mismatch"
  | "already_in_target_state"
  | "hard_protected"
  | "policy_protected_tag"
  | "production"
  | "recently_rolled_back"
  | "growing_service"
  | "irreversible"
  | "not_auto_approved"
  | "low_confidence";

export interface GuardrailDecision {
  verdict: GuardrailVerdict;
  /** Checks that fired, in evaluation order. Empty when verdict is `auto`. */
  checks: GuardrailCheck[];
  /** Human-readable reasons, one per check. Stored as `actions.policy_reason`. */
  reasons: string[];
  reversible: boolean;
  /** Take a snapshot before executing (irreversible storage actions). */
  requiresSnapshot: boolean;
}

/** Tags that block an action outright, regardless of policy. */
export const HARD_PROTECTION_TAGS: Readonly<Record<string, string>> = {
  "do-not-terminate": "true",
};

/** Used when an organization has no enabled policy: nothing destructive runs unattended. */
export const DEFAULT_POLICY: GuardrailPolicy = {
  name: "Default (built-in)",
  enabled: true,
  protectedTags: { "do-not-terminate": "true", env: "production" },
  autoApproveActions: ["label_resource"],
  minAutoConfidence: 0.9,
};

/** Above this growth (% per day) a service counts as becoming critical. Matches decision-engine. */
export const GROWTH_GUARD_PCT_PER_DAY = 6;

/** After a rollback, the same action on the same resource needs approval for this long. */
export const ROLLBACK_COOL_OFF_MS = 7 * 24 * 3_600_000;

const PRODUCTION_ENVS = new Set(["prod", "production"]);

/** Actions that change what a workload can do. Labelling doesn't. */
const DISRUPTIVE: ReadonlySet<ActionType> = new Set([
  "stop_instance",
  "cap_instances",
  "delete_disk",
]);

const ACTION_RESOURCE: Partial<Record<ActionType, ResourceType>> = {
  stop_instance: "compute",
  cap_instances: "cloud_function",
  delete_disk: "disk",
};

const TARGET_STATES: Partial<Record<ActionType, ReadonlySet<string>>> = {
  stop_instance: new Set(["STOPPED", "STOPPING", "TERMINATED", "SUSPENDED", "DELETED"]),
  delete_disk: new Set(["DELETED", "DELETING"]),
};

/** Case-insensitive tag match on both key and value. */
function matchingTags(tags: Record<string, string>, wanted: Record<string, string>): string[] {
  const lower = new Map(
    Object.entries(tags).map(([k, v]) => [k.toLowerCase(), String(v).toLowerCase()]),
  );
  return Object.entries(wanted)
    .filter(([k, v]) => lower.get(k.toLowerCase()) === String(v).toLowerCase())
    .map(([k, v]) => `${k}=${v}`);
}

export function isProduction(tags: Record<string, string>): boolean {
  return Object.entries(tags).some(
    ([k, v]) => k.toLowerCase() === "env" && PRODUCTION_ENVS.has(String(v).toLowerCase()),
  );
}

/**
 * Combine every enabled policy into the strictest effective policy:
 * protected tags are unioned, auto-approve lists intersected, and the
 * highest confidence threshold wins.
 */
export function effectivePolicy(policies: readonly GuardrailPolicy[]): GuardrailPolicy {
  const enabled = policies.filter((p) => p.enabled);
  if (enabled.length === 0) return DEFAULT_POLICY;
  const [first, ...rest] = enabled;
  return {
    name: enabled.map((p) => p.name).join(" + "),
    enabled: true,
    protectedTags: Object.assign({}, ...enabled.map((p) => p.protectedTags)),
    autoApproveActions: first!.autoApproveActions.filter((a) =>
      rest.every((p) => p.autoApproveActions.includes(a)),
    ),
    minAutoConfidence: Math.max(...enabled.map((p) => p.minAutoConfidence)),
  };
}

export function evaluateGuardrails(input: GuardrailInput): GuardrailDecision {
  const { actionType, resource, confidence } = input;
  const policy = effectivePolicy(input.policies);
  const reversible = REVERSIBLE_ACTIONS.has(actionType);
  const disruptive = DISRUPTIVE.has(actionType);
  const checks: GuardrailCheck[] = [];
  const reasons: string[] = [];
  const decision = (verdict: GuardrailVerdict): GuardrailDecision => ({
    verdict,
    checks,
    reasons,
    reversible,
    requiresSnapshot: actionType === "delete_disk",
  });
  const flag = (check: GuardrailCheck, reason: string) => {
    checks.push(check);
    reasons.push(reason);
  };

  // ── Hard stops ────────────────────────────────────────────────────────────
  const expectedType = ACTION_RESOURCE[actionType];
  if (expectedType && expectedType !== resource.resourceType) {
    flag(
      "resource_type_mismatch",
      `${actionType} applies to ${expectedType} resources, not ${resource.resourceType}`,
    );
    return decision("block");
  }

  const status = (resource.status ?? "").toUpperCase();
  if (TARGET_STATES[actionType]?.has(status)) {
    flag("already_in_target_state", `Resource is already ${status}`);
    return decision("block");
  }

  const hard = matchingTags(resource.tags, HARD_PROTECTION_TAGS);
  if (hard.length > 0 && disruptive) {
    flag("hard_protected", `Protected by tag ${hard.join(", ")}: never changed automatically`);
    return decision("block");
  }

  // ── Soft reasons: each one forces a human approval ────────────────────────
  const protectedBy = matchingTags(resource.tags, policy.protectedTags).filter(
    (t) => !hard.includes(t),
  );
  if (protectedBy.length > 0) {
    flag("policy_protected_tag", `Matches protected tag ${protectedBy.join(", ")}`);
  }

  if (isProduction(resource.tags) && !checks.includes("policy_protected_tag")) {
    flag("production", "Production resource: changes need an approver");
  }

  const now = input.now ?? new Date();
  if (
    input.lastRolledBackAt &&
    now.getTime() - input.lastRolledBackAt.getTime() < ROLLBACK_COOL_OFF_MS
  ) {
    flag(
      "recently_rolled_back",
      `Someone rolled back ${actionType} on this resource on ${input.lastRolledBackAt.toISOString().slice(0, 10)}`,
    );
  }

  const growth = resource.growthRatePctPerDay ?? 0;
  if (disruptive && growth > GROWTH_GUARD_PCT_PER_DAY) {
    flag(
      "growing_service",
      `Usage growing ${growth.toFixed(1)}%/day: this service may be becoming critical`,
    );
  }

  if (!reversible) {
    flag(
      "irreversible",
      `${actionType} cannot be undone: a snapshot is taken first, and an approver must confirm`,
    );
  }

  if (!policy.autoApproveActions.includes(actionType)) {
    flag("not_auto_approved", `Policy "${policy.name}" doesn't auto-approve ${actionType}`);
  }

  if (confidence < policy.minAutoConfidence) {
    flag(
      "low_confidence",
      `Confidence ${(confidence * 100).toFixed(0)}% is below the ${(policy.minAutoConfidence * 100).toFixed(0)}% auto-fix threshold`,
    );
  }

  // Hard-protected tags still apply to non-disruptive actions: ask first.
  if (hard.length > 0) {
    flag("hard_protected", `Protected by tag ${hard.join(", ")}`);
  }

  return decision(checks.length === 0 ? "auto" : "approval");
}
