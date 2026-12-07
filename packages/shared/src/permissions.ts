/**
 * Role-based permissions (CASL). Shared so the API enforces exactly what
 * the web app uses to show or hide controls.
 *
 * viewer    read everything except invites and API keys (incl. what-if cost maths)
 * approver  + approve/reject/roll back actions, give anomaly feedback, trigger scans
 * admin     + budgets, simulations, organization settings, members, invites, API keys,
 *           integrations and notification channels
 *
 * API keys get their role's permissions, except that they can never change
 * who has access (members, invites, keys, the organization itself) or where
 * data is sent (integrations): a leaked key must not be able to keep itself
 * alive, add people or route notifications to an outside address.
 */
import { AbilityBuilder, createMongoAbility, type MongoAbility } from "@casl/ability";
import { MemberRole } from "./enums";

export const PermissionAction = [
  "read",
  "create",
  "update",
  "delete",
  "decide",
  "rollback",
  "trigger",
  "manage",
] as const;
export type PermissionAction = (typeof PermissionAction)[number];

export const PermissionSubject = [
  "all",
  "Action",
  "Anomaly",
  "Cost",
  "Budget",
  "Scan",
  "Simulation",
  "Organization",
  "Member",
  "Invite",
  "ApiKey",
  "Integration",
] as const;
export type PermissionSubject = (typeof PermissionSubject)[number];

export type Permission = readonly [PermissionAction, PermissionSubject];
export type AppAbility = MongoAbility<[PermissionAction, PermissionSubject]>;

export type PrincipalKind = "user" | "api_key";

/** Subjects that control who can access an organization. */
const ACCESS_SUBJECTS: PermissionSubject[] = [
  "Organization",
  "Member",
  "Invite",
  "ApiKey",
  "Integration",
];

export function defineAbilityFor(role: MemberRole, kind: PrincipalKind = "user"): AppAbility {
  const { can, cannot, build } = new AbilityBuilder<AppAbility>(createMongoAbility);

  if (role === "admin") {
    can("manage", "all");
  } else {
    can("read", "all");
    cannot("read", ["Invite", "ApiKey"]);
    if (role === "approver") {
      can(["decide", "rollback"], "Action");
      can("update", "Anomaly");
      can("trigger", "Scan");
    }
  }

  if (kind === "api_key") {
    cannot(["create", "update", "delete"], ACCESS_SUBJECTS);
    cannot("read", ["Invite", "ApiKey"]);
  }
  return build();
}

export const ROLE_RANK: Record<MemberRole, number> = { viewer: 0, approver: 1, admin: 2 };

/** Lowest role that holds `permission` as a signed-in user. */
export function minimumRole(permission: Permission): MemberRole {
  const [action, subject] = permission;
  const role = MemberRole.options.find((r) => defineAbilityFor(r).can(action, subject));
  if (!role) throw new Error(`No role can ${action} ${subject}`);
  return role;
}
