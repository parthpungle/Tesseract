/**
 * Realtime events pushed to dashboards. Every event goes to one
 * organization's Socket.IO room, `org:<orgId>`.
 *
 * Publishers:
 *  - API with an embedded worker: emits straight on its Socket.IO server.
 *  - Standalone worker: @socket.io/redis-emitter → Redis → every API
 *    instance's @socket.io/redis-adapter (see ./redis.ts).
 */
import type { RealtimeEvent, RealtimeEventType } from "@cloudsnip/shared";

export type { RealtimeEvent, RealtimeEventType } from "@cloudsnip/shared";

export interface RealtimePublisher {
  publish(orgId: string, event: RealtimeEvent): void;
}

export const orgRoom = (orgId: string) => `org:${orgId}`;

export const nullPublisher: RealtimePublisher = { publish() {} };

/** Keeps events in memory; for tests. */
export class MemoryPublisher implements RealtimePublisher {
  readonly events: { orgId: string; event: RealtimeEvent }[] = [];
  publish(orgId: string, event: RealtimeEvent) {
    this.events.push({ orgId, event });
  }
  ofType<T extends RealtimeEventType>(type: T) {
    return this.events
      .filter((e) => e.event.type === type)
      .map((e) => ({ orgId: e.orgId, ...(e.event as Extract<RealtimeEvent, { type: T }>) }));
  }
}
