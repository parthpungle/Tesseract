/** Build-time settings (VITE_*). See .env.example. */
const env = import.meta.env;

export const API_URL: string = (env.VITE_API_URL ?? "").replace(/\/$/, "");

export const AUTH_MODE: "dev" | "oidc" = env.VITE_AUTH_MODE === "oidc" ? "oidc" : "dev";

export const OIDC = {
  authority: env.VITE_OIDC_AUTHORITY as string | undefined,
  clientId: env.VITE_OIDC_CLIENT_ID as string | undefined,
  scope: (env.VITE_OIDC_SCOPE as string | undefined) ?? "openid profile email",
  audience: env.VITE_OIDC_AUDIENCE as string | undefined,
};
