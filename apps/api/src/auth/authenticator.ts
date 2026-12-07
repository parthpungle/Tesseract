/**
 * Turns a bearer credential into a principal, and a principal plus an
 * optional organization id into an org-scoped role. Shared by HTTP requests
 * and the Socket.IO handshake so both enforce the same rules.
 */
import { apiKeys, type Database, memberships, users } from "@tesseract/db";
import type { MemberRole } from "@tesseract/shared";
import { and, eq, isNull, lt, or, sql } from "drizzle-orm";
import { HttpError } from "../lib/http-errors";
import { API_KEY_PREFIX, parseApiKey, sameHash, sha256 } from "./secrets";
import type { TokenVerifier, VerifiedIdentity } from "./tokens";

export type Principal =
  | {
      kind: "user";
      userId: string;
      email: string;
      name: string | null;
      emailVerified: boolean;
    }
  | { kind: "api_key"; apiKeyId: string; orgId: string; role: MemberRole; name: string };

/** Who did something, as recorded in the audit trail. */
export type Actor = { type: "user"; userId: string } | { type: "api_key"; apiKeyId: string };

export const actorOf = (p: Principal): Actor =>
  p.kind === "user"
    ? { type: "user", userId: p.userId }
    : { type: "api_key", apiKeyId: p.apiKeyId };

const unauthorized = (message: string) => new HttpError(401, message);
const forbidden = (message: string) => new HttpError(403, message);

/** Cached subject → user id, so most requests skip the user upsert. Ids never change. */
const USER_CACHE_TTL_MS = 60_000;
const USER_CACHE_MAX = 10_000;
/** last_seen_at / last_used_at are written at most this often. */
const TOUCH_EVERY = sql`interval '5 minutes'`;

export class Authenticator {
  private readonly userCache = new Map<
    string,
    { principal: Extract<Principal, { kind: "user" }>; expires: number }
  >();

  constructor(
    private readonly db: Database,
    private readonly verifyToken: TokenVerifier,
  ) {}

  /** Parse `Authorization: Bearer …` and authenticate it. */
  async fromHeader(header: string | undefined): Promise<Principal> {
    const m = header ? /^Bearer\s+(\S+)$/i.exec(header) : null;
    if (!m) throw unauthorized("Missing bearer token");
    return this.authenticate(m[1]!);
  }

  async authenticate(token: string): Promise<Principal> {
    if (token.startsWith(API_KEY_PREFIX)) return this.apiKey(token);
    return this.user(await this.verifyToken(token));
  }

  /**
   * The caller's role in an organization. Without `requestedOrgId` a user
   * who belongs to exactly one organization gets that one.
   * Non-members and unknown organizations both get 403, so ids can't be probed.
   */
  async resolveOrg(
    principal: Principal,
    requestedOrgId: string | undefined,
  ): Promise<{ orgId: string; role: MemberRole }> {
    if (principal.kind === "api_key") {
      if (requestedOrgId && requestedOrgId !== principal.orgId) {
        throw forbidden("This API key belongs to another organization");
      }
      return { orgId: principal.orgId, role: principal.role };
    }

    if (requestedOrgId) {
      const [m] = await this.db
        .select({ role: memberships.role })
        .from(memberships)
        .where(
          and(eq(memberships.userId, principal.userId), eq(memberships.orgId, requestedOrgId)),
        );
      if (!m) throw forbidden("You are not a member of this organization");
      return { orgId: requestedOrgId, role: m.role };
    }

    const rows = await this.db
      .select({ orgId: memberships.orgId, role: memberships.role })
      .from(memberships)
      .where(eq(memberships.userId, principal.userId))
      .limit(2);
    if (rows.length === 1) return rows[0]!;
    if (rows.length === 0) {
      throw forbidden(
        "You don't belong to an organization yet. Create one with POST /api/orgs or accept an invite.",
      );
    }
    throw new HttpError(
      400,
      "You belong to several organizations: pick one with the x-org-id header",
    );
  }

  private async apiKey(token: string): Promise<Principal> {
    const parsed = parseApiKey(token);
    if (!parsed) throw unauthorized("Invalid API key");
    const now = new Date();
    const [key] = await this.db.select().from(apiKeys).where(eq(apiKeys.prefix, parsed.prefix));
    if (!key || !sameHash(sha256(parsed.secret), key.secretHash)) {
      throw unauthorized("Invalid API key");
    }
    if (key.revokedAt) throw unauthorized("API key revoked");
    if (key.expiresAt && new Date(key.expiresAt) <= now) throw unauthorized("API key expired");

    await this.db
      .update(apiKeys)
      .set({ lastUsedAt: now })
      .where(
        and(
          eq(apiKeys.id, key.id),
          or(isNull(apiKeys.lastUsedAt), lt(apiKeys.lastUsedAt, sql`now() - ${TOUCH_EVERY}`)),
        ),
      );
    return { kind: "api_key", apiKeyId: key.id, orgId: key.orgId, role: key.role, name: key.name };
  }

  /** Find or create the user for a verified identity. */
  private async user(id: VerifiedIdentity): Promise<Principal> {
    const cached = this.userCache.get(id.subject);
    if (cached && cached.expires > Date.now()) return cached.principal;

    let [row] = await this.db.select().from(users).where(eq(users.authSubject, id.subject));

    if (!row) {
      const [byEmail] = await this.db
        .select()
        .from(users)
        .where(sql`lower(${users.email}) = ${id.email}`);
      if (byEmail) {
        // A user created before first sign-in (e.g. migrated) is claimed by
        // the identity that proves it owns the email.
        if (byEmail.authSubject) {
          throw forbidden("This email is already linked to a different sign-in");
        }
        if (!id.emailVerified) {
          throw forbidden("Verify your email address with your identity provider first");
        }
        [row] = await this.db
          .update(users)
          .set({ authSubject: id.subject, name: byEmail.name ?? id.name })
          .where(and(eq(users.id, byEmail.id), isNull(users.authSubject)))
          .returning();
      } else {
        // Concurrent first requests race here; the loser re-reads the winner's row.
        await this.db
          .insert(users)
          .values({ authSubject: id.subject, email: id.email, name: id.name })
          .onConflictDoNothing();
      }
      if (!row) {
        [row] = await this.db.select().from(users).where(eq(users.authSubject, id.subject));
      }
      if (!row) throw forbidden("This email is already linked to a different sign-in");
    }

    await this.db
      .update(users)
      .set({ lastSeenAt: new Date() })
      .where(
        and(
          eq(users.id, row.id),
          or(isNull(users.lastSeenAt), lt(users.lastSeenAt, sql`now() - ${TOUCH_EVERY}`)),
        ),
      );

    const principal = {
      kind: "user" as const,
      userId: row.id,
      email: row.email,
      name: row.name,
      emailVerified: id.emailVerified,
    };
    if (this.userCache.size >= USER_CACHE_MAX) this.userCache.clear();
    this.userCache.set(id.subject, { principal, expires: Date.now() + USER_CACHE_TTL_MS });
    return principal;
  }
}
