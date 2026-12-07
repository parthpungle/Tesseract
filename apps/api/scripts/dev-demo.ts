/**
 * Local demo API with no database to set up: in-process Postgres (PGlite)
 * with all migrations, the embedded pipeline and the demo cloud. Data lives
 * in memory and is gone on restart. For frontend work and demos only.
 *
 *   pnpm dev:demo        (then `pnpm dev:web` and open http://localhost:5173)
 */
// Telemetry is off unless OTEL_EXPORTER_OTLP_ENDPOINT / SENTRY_DSN are set.
import "../src/instrument";
import { createTestDb } from "@tesseract/db/testing";
import { traceLogFields } from "@tesseract/telemetry";
import { loadConfig } from "../src/config";
import { createServer } from "../src/services";

const config = loadConfig({ WORKER_MODE: "embedded", ...process.env });
if (config.NODE_ENV === "production") {
  throw new Error("dev-demo uses an in-memory database and must not run in production");
}

const { db, close } = await createTestDb();
const { app } = await createServer({
  db,
  config,
  logger: { level: config.LOG_LEVEL, transport: { target: "pino-pretty" }, mixin: traceLogFields },
});
app.addHook("onClose", close);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => void app.close().then(() => process.exit(0)));
}

await app.listen({ host: config.HOST, port: config.PORT });
app.log.info("Demo API on in-memory PGlite. Sign in from the web app with any email.");
