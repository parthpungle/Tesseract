/**
 * The signed-in user, their organizations, the current one and what they
 * may do there (the same CASL rules the API enforces).
 */
import { getGetMeQueryKey, type OrgSummary, useGetMe } from "@tesseract/api-client";
import {
  type AppAbility,
  defineAbilityFor,
  type PermissionAction,
  type PermissionSubject,
} from "@tesseract/shared";
import { useEffect, useMemo } from "react";
import { queryClient } from "./api";
import { useAuth } from "./auth";
import { useOrg } from "./org";

export function useSession() {
  const status = useAuth((s) => s.status);
  const me = useGetMe({ query: { enabled: status === "signed-in", staleTime: 5 * 60_000 } });
  const { orgId, setOrgId } = useOrg();
  const orgs = me.data?.organizations ?? [];
  const current: OrgSummary | null = orgs.find((o) => o.id === orgId) ?? orgs[0] ?? null;

  useEffect(() => {
    if (current && current.id !== orgId) setOrgId(current.id);
  }, [current, orgId, setOrgId]);

  return {
    me,
    user: me.data?.user ?? null,
    orgs,
    current,
    /** True once the remembered org matches a membership, so org-scoped queries can run. */
    ready: Boolean(current && current.id === orgId),
  };
}

/** Switch organization and drop every cached org-scoped response. */
export function switchOrg(orgId: string) {
  useOrg.getState().setOrgId(orgId);
  const meKey = getGetMeQueryKey()[0];
  queryClient.removeQueries({ predicate: (q) => q.queryKey[0] !== meKey });
}

export function useAbility(): AppAbility {
  const { current } = useSession();
  return useMemo(() => defineAbilityFor(current?.role ?? "viewer"), [current?.role]);
}

export function useCan(action: PermissionAction, subject: PermissionSubject): boolean {
  return useAbility().can(action, subject);
}
