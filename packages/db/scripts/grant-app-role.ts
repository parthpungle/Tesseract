/**
 * Gives the API/worker role access to the tables, after migrations, as the
 * owner. Idempotent; run it after every `db:migrate` in a deployment (the
 * Terraform migrate job does). The role must already exist.
 *
 *   DATABASE_URL=<owner url> APP_DB_ROLE=tesseract_app pnpm --filter @tesseract/db db:grant-app-role
 */
import postgres from "postgres";

const url = process.env.DATABASE_URL;
const role = process.env.APP_DB_ROLE ?? "tesseract_app";
if (!url) throw new Error("DATABASE_URL (the owner's) is not set");

const sql = postgres(url, { max: 1 });
try {
  const [found] = await sql<{ rolsuper: boolean; rolbypassrls: boolean }[]>`
    select rolsuper, rolbypassrls from pg_roles where rolname = ${role}`;
  if (!found) throw new Error(`Role ${role} doesn't exist; create it first`);
  // Row-Level Security is the tenant boundary; a role that skips it sees every org.
  if (found.rolsuper || found.rolbypassrls) {
    throw new Error(`Role ${role} bypasses Row-Level Security (superuser or BYPASSRLS)`);
  }
  const r = sql(role); // quoted identifier
  await sql`grant usage on schema public to ${r}`;
  await sql`grant select, insert, update, delete on all tables in schema public to ${r}`;
  await sql`grant usage, select on all sequences in schema public to ${r}`;
  await sql`alter default privileges in schema public grant select, insert, update, delete on tables to ${r}`;
  await sql`alter default privileges in schema public grant usage, select on sequences to ${r}`;
  console.log(`[db] granted table access to ${role}`);
} finally {
  await sql.end();
}
