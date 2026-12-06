/**
 * Bearer-token verification.
 *
 * oidc: any OIDC/OAuth provider that issues JWT access tokens (WorkOS
 * AuthKit, Clerk, Auth0, Okta, …). Keys come from its JWKS endpoint, which
 * jose caches and refreshes on key rotation.
 * dev: HS256 tokens minted by POST /auth/dev/token for local work and tests.
 */
import {
  createRemoteJWKSet,
  type JWTPayload,
  type JWTVerifyGetKey,
  errors as joseErrors,
  jwtVerify,
  SignJWT,
} from "jose";
import type { Config } from "../config";
import { HttpError } from "../lib/http-errors";

export interface VerifiedIdentity {
  /** Provider's stable user id (`sub`). */
  subject: string;
  email: string;
  /** Only verified emails may claim invites or link to an existing user. */
  emailVerified: boolean;
  name: string | null;
}

export type TokenVerifier = (token: string) => Promise<VerifiedIdentity>;

export const DEV_ISSUER = "cloudsnip-dev";
export const DEV_AUDIENCE = "cloudsnip-api";
const CLOCK_TOLERANCE_S = 5;

const unauthorized = (message: string) => new HttpError(401, message);

export function createTokenVerifier(
  config: Pick<
    Config,
    | "AUTH_MODE"
    | "DEV_AUTH_SECRET"
    | "AUTH_ISSUER"
    | "AUTH_AUDIENCE"
    | "AUTH_JWKS_URL"
    | "AUTH_EMAIL_CLAIM"
  >,
  /** Override the key source (tests use a local JWKS). */
  keys?: JWTVerifyGetKey,
): TokenVerifier {
  if (config.AUTH_MODE === "dev") {
    const secret = new TextEncoder().encode(config.DEV_AUTH_SECRET);
    return async (token) => {
      const payload = await verify(() =>
        jwtVerify(token, secret, {
          issuer: DEV_ISSUER,
          audience: DEV_AUDIENCE,
          algorithms: ["HS256"],
          clockTolerance: CLOCK_TOLERANCE_S,
        }),
      );
      return identityFrom(payload, "email", true);
    };
  }

  const jwks = keys ?? createRemoteJWKSet(new URL(config.AUTH_JWKS_URL!));
  return async (token) => {
    const payload = await verify(() =>
      jwtVerify(token, jwks, {
        issuer: config.AUTH_ISSUER,
        ...(config.AUTH_AUDIENCE ? { audience: config.AUTH_AUDIENCE } : {}),
        // Asymmetric only: an HS256 token must never verify against a public key.
        algorithms: ["RS256", "RS384", "RS512", "PS256", "ES256", "ES384", "EdDSA"],
        clockTolerance: CLOCK_TOLERANCE_S,
      }),
    );
    return identityFrom(payload, config.AUTH_EMAIL_CLAIM, false);
  };
}

async function verify(run: () => Promise<{ payload: JWTPayload }>): Promise<JWTPayload> {
  try {
    return (await run()).payload;
  } catch (err) {
    if (err instanceof joseErrors.JWTExpired) throw unauthorized("Token expired");
    if (err instanceof joseErrors.JWKSTimeout) {
      throw new HttpError(503, "Couldn't verify the token right now");
    }
    if (err instanceof joseErrors.JOSEError) throw unauthorized("Invalid token");
    // JWKS endpoint unreachable and the like: not the caller's fault.
    throw new HttpError(503, "Couldn't verify the token right now");
  }
}

function identityFrom(
  payload: JWTPayload,
  emailClaim: string,
  trustEmail: boolean,
): VerifiedIdentity {
  if (!payload.sub) throw unauthorized("Token has no subject");
  const email = payload[emailClaim];
  if (typeof email !== "string" || !email.includes("@")) {
    throw unauthorized(
      `Token has no ${emailClaim} claim. Add email and email_verified to your identity provider's access-token template.`,
    );
  }
  const name = payload.name;
  return {
    subject: payload.sub,
    email: email.trim().toLowerCase(),
    emailVerified: trustEmail || payload.email_verified === true,
    name: typeof name === "string" && name.trim() ? name.trim() : null,
  };
}

/** Mint a development token. Only reachable when AUTH_MODE=dev. */
export async function signDevToken(
  secret: string,
  user: { email: string; name?: string | null },
  ttl = "12h",
): Promise<string> {
  const email = user.email.trim().toLowerCase();
  return new SignJWT({ email, email_verified: true, ...(user.name ? { name: user.name } : {}) })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(`dev|${email}`)
    .setIssuer(DEV_ISSUER)
    .setAudience(DEV_AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(ttl)
    .sign(new TextEncoder().encode(secret));
}
