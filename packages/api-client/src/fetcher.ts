/**
 * Fetch wrapper used by every generated hook (orval `mutator`).
 * Adds the base URL and tenant header, and throws ApiError on non-2xx so
 * TanStack Query puts failures in `error` instead of `data`.
 */

export interface ApiClientConfig {
  baseUrl: string;
  /** Organization for the dev `x-org-id` header (phase 2). Replaced by a bearer token in phase 4. */
  getOrgId?: () => string | null | undefined;
  getToken?: () => string | null | undefined | Promise<string | null | undefined>;
}

let config: ApiClientConfig = { baseUrl: "" };

export function configureApiClient(next: ApiClientConfig) {
  config = { ...config, ...next };
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: {
      statusCode?: number;
      error?: string;
      message?: string;
      details?: unknown;
    } | null,
  ) {
    super(body?.message ?? `Request failed with status ${status}`);
    this.name = "ApiError";
  }
}

export async function apiFetch<T>(url: string, options: RequestInit = {}): Promise<T> {
  const headers = new Headers(options.headers);
  const orgId = config.getOrgId?.();
  if (orgId) headers.set("x-org-id", orgId);
  const token = await config.getToken?.();
  if (token) headers.set("authorization", `Bearer ${token}`);

  const res = await fetch(`${config.baseUrl}${url}`, { ...options, headers });
  const text = res.status === 204 ? "" : await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) throw new ApiError(res.status, data);
  return { data, status: res.status, headers: res.headers } as T;
}
