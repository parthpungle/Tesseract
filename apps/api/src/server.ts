import { createDb } from "@cloudsnip/db";
import { loadConfig } from "./config";
import { createServer } from "./services";

const config = loadConfig();
const { db, close } = createDb(config.DATABASE_URL);
const { app } = await createServer({
  db,
  config,
  logger:
    config.NODE_ENV === "development"
      ? { level: config.LOG_LEVEL, transport: { target: "pino-pretty" } }
      : { level: config.LOG_LEVEL },
});

app.addHook("onClose", async () => {
  await close();
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    app.log.info({ signal }, "shutting down");
    void app.close().then(() => process.exit(0));
  });
}

await app.listen({ host: config.HOST, port: config.PORT });
