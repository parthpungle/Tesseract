import { type SQL, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";

/** Numeric aggregate that never returns NULL and is parsed to a JS number. */
export const num = (expr: SQL) => sql<number>`coalesce(${expr}, 0)`.mapWith(Number);

/** postgres-js hands timestamps over as strings, PGlite as Date objects. */
export const toDate = (v: string | Date) => new Date(v);

/** `date_trunc` in UTC. `unit` is whitelisted, so it is inlined (GROUP BY must match). */
export const truncUtc = (unit: "hour" | "day", col: AnyPgColumn) =>
  sql<Date>`date_trunc('${sql.raw(unit)}', ${col}, 'UTC')`.mapWith(toDate);

export const bucketUnit = (hours: number) => (hours > 48 ? ("day" as const) : ("hour" as const));

export const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000);
export const daysAgo = (d: number) => hoursAgo(d * 24);
