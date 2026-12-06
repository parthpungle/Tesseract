/**
 * API keys and invite tokens: random secrets of which only a SHA-256 is
 * stored. The plaintext is returned once, at creation.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export const API_KEY_PREFIX = "csk_";

export const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

export function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a, "hex");
  const y = Buffer.from(b, "hex");
  return x.length === y.length && timingSafeEqual(x, y);
}

/** `csk_<12 hex prefix>_<43 char secret>`. The prefix is safe to show and log. */
export function generateApiKey() {
  const prefix = randomBytes(6).toString("hex");
  const secret = randomBytes(32).toString("base64url");
  return { key: `${API_KEY_PREFIX}${prefix}_${secret}`, prefix, secretHash: sha256(secret) };
}

export function parseApiKey(token: string): { prefix: string; secret: string } | null {
  const m = /^csk_([0-9a-f]{12})_([A-Za-z0-9_-]{43})$/.exec(token);
  return m ? { prefix: m[1]!, secret: m[2]! } : null;
}

export function generateInviteToken() {
  const token = randomBytes(32).toString("base64url");
  return { token, tokenHash: sha256(token) };
}
