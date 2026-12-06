/**
 * Writes the OpenAPI document to packages/api-client/openapi.json without
 * starting a server or connecting to a database. orval generates the typed
 * client from that file.
 */
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Database } from "@cloudsnip/db";
import { buildApp } from "../src/app";
import { loadConfig } from "../src/config";

const out = fileURLToPath(new URL("../../../packages/api-client/openapi.json", import.meta.url));

const app = await buildApp({
  db: {} as Database, // never queried: no requests are made
  config: loadConfig({ NODE_ENV: "test", API_DOCS: "false" }),
  logger: false,
});
await app.ready();
writeFileSync(out, `${JSON.stringify(app.swagger(), null, 2)}\n`);
await app.close();
console.log(`[openapi] wrote ${out}`);
