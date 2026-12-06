/**
 * Socket.IO on the API's HTTP server. Each socket joins its organization's
 * room (`org:<id>`); the pipeline publishes into those rooms.
 *
 * With Redis, @socket.io/redis-adapter fans events out across API instances
 * and receives events the standalone worker emits via @socket.io/redis-emitter.
 *
 * Auth: phase 2 dev mode reads `auth.orgId` (or the x-org-id header) from the
 * handshake. Phase 4 swaps this for the same JWT check as HTTP requests.
 */
import { type Database, organizations } from "@cloudsnip/db";
import { orgRoom, type RealtimePublisher } from "@cloudsnip/pipeline";
import { createAdapter } from "@socket.io/redis-adapter";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { Redis } from "ioredis";
import { Server } from "socket.io";
import { z } from "zod";
import type { Config } from "./config";
import { ORG_HEADER } from "./plugins/tenant";

const OrgId = z.uuid();

export function attachRealtime(
  app: FastifyInstance,
  opts: { db: Database; config: Config; redis?: Redis | null },
) {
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
    const raw =
      (socket.handshake.auth as { orgId?: unknown } | undefined)?.orgId ??
      socket.handshake.headers[ORG_HEADER];
    const parsed = OrgId.safeParse(raw);
    if (!parsed.success) return next(new Error(`Missing or invalid orgId`));
    const [org] = await opts.db
      .select({ id: organizations.id })
      .from(organizations)
      .where(eq(organizations.id, parsed.data));
    if (!org) return next(new Error("Unknown organization"));
    socket.data.orgId = parsed.data;
    next();
  });
  io.on("connection", (socket) => {
    void socket.join(orgRoom(socket.data.orgId as string));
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
