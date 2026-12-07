// First: telemetry must be running before Fastify loads (see instrument.ts).
import "./instrument";
import { createDb } from "@tesseract/db";
import { traceLogFields } from "@tesseract/telemetry";
import { loadConfig } from "./config";
import { telemetry } from "./instrument";
import { createServer } from "./services";

const config = loadConfig();
const { db, close } = createDb(config.DATABASE_URL);
const { app } = await createServer({
  db,
  config,
  logger:
    config.NODE_ENV === "development"
      ? { level: config.LOG_LEVEL, transport: { target: "pino-pretty" }, mixin: traceLogFields }
      : { level: config.LOG_LEVEL, mixin: traceLogFields },
});

app.addHook("onClose", async () => {
  await close();
  await telemetry.shutdown();
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    app.log.info({ signal }, "shutting down");
    void app.close().then(() => process.exit(0));
  });
}

await app.listen({ host: config.HOST, port: config.PORT });
