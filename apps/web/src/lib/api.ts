/**
 * TanStack Query client and API wiring: every generated hook sends the
 * current token and organization; a 401 ends the session.
 */

import { MutationCache, QueryCache, QueryClient } from "@tanstack/react-query";
import { ApiError, configureApiClient } from "@tesseract/api-client";
import { toast } from "sonner";
import { endSession, getAccessToken } from "./auth";
import { API_URL } from "./env";
import { useOrg } from "./org";

configureApiClient({
  baseUrl: API_URL,
  getToken: getAccessToken,
  getOrgId: () => useOrg.getState().orgId,
});

function onUnauthorized(error: unknown) {
  if (error instanceof ApiError && error.status === 401) {
    endSession("Your session expired. Sign in again.");
    return true;
  }
  return false;
}

export const queryClient = new QueryClient({
  queryCache: new QueryCache({ onError: (error) => onUnauthorized(error) }),
  mutationCache: new MutationCache({
    onError: (error, _vars, _ctx, mutation) => {
      if (onUnauthorized(error)) return;
      // Mutations that handle their own errors set meta.silent.
      if (mutation.meta?.silent) return;
      toast.error(error instanceof Error ? error.message : "Something went wrong");
    },
  }),
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      refetchOnWindowFocus: true,
      // Client errors won't fix themselves; retry only network and 5xx.
      retry: (failures, error) =>
        !(error instanceof ApiError && error.status < 500) && failures < 2,
    },
  },
});

/**
 * Invalidate every query whose key starts with one of these API paths.
 * Orval keys are `[path, params?]`.
 */
export function invalidatePaths(...prefixes: string[]) {
  return queryClient.invalidateQueries({
    predicate: (q) => {
      const key = q.queryKey[0];
      return typeof key === "string" && prefixes.some((p) => key.startsWith(p));
    },
  });
}
