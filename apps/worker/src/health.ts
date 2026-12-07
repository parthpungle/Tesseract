/**
 * Minimal HTTP health endpoint. Platforms that expect every container to
 * listen on a port (Cloud Run, Kubernetes probes) get `GET /health`; the
 * worker itself serves nothing else. Started only when HEALTH_PORT (or
 * Cloud Run's PORT) is set.
 */
import { createServer, type Server } from "node:http";

export interface HealthState {
  /** False once shutdown starts, so the platform stops routing probes as healthy. */
  ready(): boolean;
}

export function startHealthServer(port: number, state: HealthState): Promise<Server> {
  const server = createServer((req, res) => {
    if (req.method === "GET" && (req.url === "/health" || req.url === "/")) {
      const ok = state.ready();
      res.writeHead(ok ? 200 : 503, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: ok ? "ok" : "stopping" }));
      return;
    }
    res.writeHead(404).end();
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, () => resolve(server));
  });
}
