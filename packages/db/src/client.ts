import { sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema";

export type Schema = typeof schema;

/** Any Drizzle Postgres database using this schema (postgres-js in prod, PGlite in tests). */
export type Database = PgDatabase<PgQueryResultHKT, Schema>;

/** A transaction handle, as passed to `withOrg` callbacks. */
export type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];

export function createDb(url = process.env.DATABASE_URL) {
  if (!url) throw new Error("DATABASE_URL is not set");
  const client = postgres(url, { max: Number(process.env.DATABASE_POOL_SIZE ?? 10) });
  const db = drizzle(client, { schema });
  return { db, close: () => client.end() };
}

/**
 * Run `fn` in a transaction scoped to one organization.
 * Sets `app.current_org_id`, which the RLS policies read, for this
 * transaction only, so pooled connections never leak tenant context.
 */
export async function withOrg<T>(
  db: Database,
  orgId: string,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.current_org_id', ${orgId}, true)`);
    return fn(tx);
  });
}
