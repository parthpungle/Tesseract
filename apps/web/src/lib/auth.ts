/**
 * Sign-in, behind one interface for both modes:
 *
 * dev   POST /auth/dev/token with any email; the token is kept in
 *       localStorage until it expires. Needs the API's AUTH_MODE=dev.
 * oidc  Authorization code + PKCE against any OIDC provider (WorkOS,
 *       Clerk, Auth0, Okta, …) via oidc-client-ts. The access token is the
 *       API bearer token; it's renewed silently before it expires.
 */
import { createDevToken } from "@tesseract/api-client";
import { UserManager, WebStorageStateStore } from "oidc-client-ts";
import { create } from "zustand";
import { AUTH_MODE, OIDC } from "./env";

export interface SessionUser {
  email: string;
  name: string | null;
}

type Status = "loading" | "signed-out" | "signed-in";

interface AuthState {
  status: Status;
  user: SessionUser | null;
  /** Why the last session ended, shown on the sign-in page. */
  notice: string | null;
}

export const useAuth = create<AuthState>(() => ({ status: "loading", user: null, notice: null }));

const DEV_KEY = "tesseract.dev-token";

/** Payload of a JWT, without verifying it (the API does that). */
function claims(token: string): Record<string, unknown> | null {
  try {
    const part = token.split(".")[1];
    if (!part) return null;
    const json = atob(part.replace(/-/g, "+").replace(/_/g, "/"));
    return JSON.parse(json) as Record<string, unknown>;
  } catch {
    return null;
  }
}

const expired = (token: string) => {
  const exp = claims(token)?.exp;
  return typeof exp !== "number" || exp * 1000 <= Date.now() + 10_000;
};

const userFrom = (c: Record<string, unknown> | null | undefined): SessionUser | null =>
  c && typeof c.email === "string"
    ? { email: c.email, name: typeof c.name === "string" ? c.name : null }
    : null;

// ─── OIDC ─────────────────────────────────────────────────────────────────────

let manager: UserManager | null = null;
function oidc(): UserManager {
  if (!manager) {
    if (!OIDC.authority || !OIDC.clientId) {
      throw new Error("VITE_OIDC_AUTHORITY and VITE_OIDC_CLIENT_ID must be set for AUTH_MODE=oidc");
    }
    manager = new UserManager({
      authority: OIDC.authority,
      client_id: OIDC.clientId,
      redirect_uri: `${window.location.origin}/auth/callback`,
      post_logout_redirect_uri: `${window.location.origin}/sign-in`,
      scope: OIDC.scope,
      response_type: "code",
      automaticSilentRenew: true,
      userStore: new WebStorageStateStore({ store: window.sessionStorage }),
      ...(OIDC.audience ? { extraQueryParams: { audience: OIDC.audience } } : {}),
    });
    manager.events.addUserSignedOut(() => endSession("You were signed out."));
    manager.events.addSilentRenewError(() => endSession("Your session expired. Sign in again."));
  }
  return manager;
}

// ─── Public API ───────────────────────────────────────────────────────────────

/** Restore any session at startup. */
export async function initAuth(): Promise<void> {
  if (AUTH_MODE === "dev") {
    const token = localStorage.getItem(DEV_KEY);
    if (token && !expired(token)) {
      useAuth.setState({ status: "signed-in", user: userFrom(claims(token)) });
    } else {
      localStorage.removeItem(DEV_KEY);
      useAuth.setState({ status: "signed-out", user: null });
    }
    return;
  }
  const user = await oidc().getUser();
  useAuth.setState(
    user && !user.expired
      ? { status: "signed-in", user: userFrom(user.profile) ?? userFrom(claims(user.access_token)) }
      : { status: "signed-out", user: null },
  );
}

/** Bearer token for API calls, or null when signed out. */
export async function getAccessToken(): Promise<string | null> {
  if (AUTH_MODE === "dev") {
    const token = localStorage.getItem(DEV_KEY);
    if (!token) return null;
    if (expired(token)) {
      endSession("Your session expired. Sign in again.");
      return null;
    }
    return token;
  }
  const user = await oidc().getUser();
  return user && !user.expired ? user.access_token : null;
}

export async function signInDev(email: string, name?: string): Promise<void> {
  const { token } = await createDevToken({ email, ...(name ? { name } : {}) });
  localStorage.setItem(DEV_KEY, token);
  useAuth.setState({ status: "signed-in", user: userFrom(claims(token)), notice: null });
}

/** Redirect to the identity provider; `returnTo` is restored after the callback. */
export async function signInOidc(returnTo = "/"): Promise<void> {
  await oidc().signinRedirect({ state: { returnTo } });
}

/** Finish the OIDC redirect; returns where to go next. */
export async function completeOidcSignIn(): Promise<string> {
  const user = await oidc().signinRedirectCallback();
  useAuth.setState({
    status: "signed-in",
    user: userFrom(user.profile) ?? userFrom(claims(user.access_token)),
    notice: null,
  });
  const state = user.state as { returnTo?: string } | undefined;
  return state?.returnTo ?? "/";
}

/** Drop the local session (expired token, 401 from the API, user signed out elsewhere). */
export function endSession(notice: string | null = null): void {
  if (AUTH_MODE === "dev") localStorage.removeItem(DEV_KEY);
  else void manager?.removeUser();
  useAuth.setState({ status: "signed-out", user: null, notice });
}

export async function signOut(): Promise<void> {
  if (AUTH_MODE === "oidc") {
    try {
      await oidc().signoutRedirect();
      return;
    } catch {
      // Provider without an end-session endpoint: forget the session locally.
    }
  }
  endSession();
}
