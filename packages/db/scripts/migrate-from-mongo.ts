/**
 * Copy the legacy MongoDB data into Postgres for one organization.
 *
 *   pnpm db:migrate-from-mongo -- --org-slug acme --org-name "Acme Inc"
 *
 * Reads MONGODB_URI and DATABASE_URL. Run `pnpm db:migrate` first.
 */
import { parseArgs } from "node:util";
import { MongoClient } from "mongodb";
import { createDb } from "../src/client";
import { migrateFromMongo } from "../src/mongo-migration";

const { values } = parseArgs({
  options: {
    "org-slug": { type: "string", default: "default" },
    "org-name": { type: "string" },
    "batch-size": { type: "string", default: "1000" },
  },
});

const mongoUri = process.env.MONGODB_URI ?? "mongodb://localhost:27017/cloudsnip";
const mongo = new MongoClient(mongoUri);
const { db, close } = createDb();

try {
  await mongo.connect();
  const report = await migrateFromMongo(db, mongo.db(), {
    orgSlug: values["org-slug"]!,
    orgName: values["org-name"],
    batchSize: Number(values["batch-size"]),
    log: console.log,
  });
  console.table(report.inserted);
  if (Object.keys(report.skipped).length) {
    console.warn("Skipped (invalid or unmapped documents):");
    console.table(report.skipped);
  }
} finally {
  await mongo.close();
  await close();
}
