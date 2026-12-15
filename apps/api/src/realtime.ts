/**
 * Socket.IO on the API's HTTP server. Each socket joins its organization's
 * room (`org:<id>`); the pipeline publishes into those rooms.
 *
 * With Redis, @socket.io/redis-adapter fans events out across API instances
 * and receives events the standalone worker emits via @socket.io/redis-emitter.
 *
 * Auth: the same credentials and membership rules as HTTP requests. Connect
 * with `auth: { token, orgId }` (or Authorization / x-org-id headers).
 * Every socket is re-checked every few minutes and dropped once its token
 * expires, its API key is revoked or its member is removed.
 */

import { createAdapter } from "@socket.io/redis-adapter";
import { orgRoom, type RealtimePublisher } from "@tesseract/pipeline";
import type { FastifyInstance } from "fastify";
import type { Redis } from "ioredis";
import { Server, type Socket } from "socket.io";
import type { Config } from "./config";
import { HttpError } from "./lib/http-errors";
import { ORG_HEADER, parseOrgHeader } from "./plugins/auth";

const RECHECK_MS = 5 * 60_000;

function credentials(socket: Socket) {
  const auth = (socket.handshake.auth ?? {}) as { token?: unknown; orgId?: unknown };
  const header = socket.handshake.headers.authorization;
  const token = typeof auth.token === "string" ? auth.token : header?.replace(/^Bearers+/i, "");
  return { token, orgId: auth.orgId ?? socket.handshake.headers[ORG_HEADER] };
}

export function attachRealtime(
  app: FastifyInstance,
  opts: { config: Config; redis?: Redis | null; recheckMs?: number },
) {
  const { authenticator } = app;
  const authorize = async (socket: Socket) => {
    const { token, orgId } = credentials(socket);
    if (!token) throw new HttpError(401, "Missing token");
    const principal = await authenticator.authenticate(token);
    return authenticator.resolveOrg(principal, parseOrgHeader(orgId));
  };

  const io = new Server(app.server, {
    cors: { origin: opts.config.CORS_ORIGINS.split(",").map((o) => o.trim()) },
    serveClient: false,
  });

  let pub: Redis | null = null;
  let sub: Redis | null = null;
  if (opts.redis) {
    pub = opts.redis.duplicate();
    sub = opts.redis.duplicate();
    io.adapter(createAdapter(pub, sub));
  }

  io.use(async (socket, next) => {
    try {
      const { orgId, role } = await authorize(socket);
      socket.data.orgId = orgId;
      socket.data.role = role;
      next();
    } catch (err) {
      const e = new Error(err instanceof HttpError ? err.message : "Unauthorized") as Error & {
        data?: unknown;
      };
      e.data = { statusCode: err instanceof HttpError ? err.statusCode : 500 };
      next(e);
    }
  });
  io.on("connection", (socket) => {
    void socket.join(orgRoom(socket.data.orgId as string));
    const timer = setInterval(() => {
      authorize(socket).then(
        ({ orgId }) => {
          if (orgId !== socket.data.orgId) socket.disconnect(true);
        },
        (err) => {
          // Only drop the socket for auth failures, not a transient DB/JWKS error.
          if (err instanceof HttpError && err.statusCode < 500) socket.disconnect(true);
        },
      );
    }, opts.recheckMs ?? RECHECK_MS);
    timer.unref();
    socket.on("disconnect", () => clearInterval(timer));
  });

  app.addHook("preClose", async () => {
    io.local.disconnectSockets(true);
    // Fastify closes the HTTP server itself; only release Socket.IO's own state.
    io.engine.close();
    await Promise.all([pub?.quit(), sub?.quit()]);
  });

  const publisher: RealtimePublisher = {
    publish: (orgId, event) => {
      io.to(orgRoom(orgId)).emit(event.type, event.data);
    },
  };
  return { io, publisher };
}
