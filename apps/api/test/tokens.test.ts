/**
 * AUTH_MODE=oidc against a local JWKS standing in for WorkOS/Clerk/Auth0.
 */
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { beforeAll, describe, expect, it } from "vitest";
import { createTokenVerifier, type TokenVerifier } from "../src/auth/tokens";
import { loadConfig } from "../src/config";
import { testConfig } from "./helpers";

const ISSUER = "https://auth.example.com/";
const AUDIENCE = "cloudsnip";

let sign: (
  claims: Record<string, unknown>,
  opts?: { iss?: string; aud?: string },
) => Promise<string>;
let verify: TokenVerifier;

beforeAll(async () => {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256" };
  sign = (claims, opts = {}) =>
    new SignJWT(claims)
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setSubject("user_01H")
      .setIssuer(opts.iss ?? ISSUER)
      .setAudience(opts.aud ?? AUDIENCE)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey);
  verify = createTokenVerifier(
    testConfig({
      AUTH_MODE: "oidc",
      AUTH_ISSUER: ISSUER,
      AUTH_AUDIENCE: AUDIENCE,
      AUTH_JWKS_URL: "https://auth.example.com/.well-known/jwks.json",
    }),
    createLocalJWKSet({ keys: [jwk] }),
  );
});

describe("oidc token verifier", () => {
  it("accepts a valid provider token and normalises the email", async () => {
    const token = await sign({ email: "Ada@Example.com", email_verified: true, name: "Ada" });
    await expect(verify(token)).resolves.toEqual({
      subject: "user_01H",
      email: "ada@example.com",
      emailVerified: true,
      name: "Ada",
    });
  });

  it("treats a missing email_verified claim as unverified", async () => {
    const id = await verify(await sign({ email: "a@example.com" }));
    expect(id.emailVerified).toBe(false);
  });

  it("rejects the wrong issuer or audience, a missing email, and dev tokens", async () => {
    await expect(
      verify(await sign({ email: "a@x.com" }, { iss: "https://evil/" })),
    ).rejects.toMatchObject({ statusCode: 401 });
    await expect(verify(await sign({ email: "a@x.com" }, { aud: "other" }))).rejects.toMatchObject({
      statusCode: 401,
    });
    await expect(verify(await sign({}))).rejects.toThrow(/no email claim/);

    const hs = await new SignJWT({ email: "a@x.com" })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject("dev|a@x.com")
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setExpirationTime("5m")
      .sign(new TextEncoder().encode(testConfig().DEV_AUTH_SECRET));
    await expect(verify(hs)).rejects.toMatchObject({ statusCode: 401 });
  });
});

describe("auth config", () => {
  it("refuses dev auth in production and incomplete oidc settings", () => {
    expect(() => loadConfig({ NODE_ENV: "production" })).toThrow(/AUTH_MODE=dev/);
    expect(() => loadConfig({ AUTH_MODE: "oidc", AUTH_ISSUER: ISSUER })).toThrow(/AUTH_JWKS_URL/);
  });
});
