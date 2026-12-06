/**
 * Realtime events pushed to dashboards. Every event goes to one
 * organization's Socket.IO room, `org:<orgId>`.
 *
 * Publishers:
 *  - API with an embedded worker: emits straight on its Socket.IO server.
 *  - Standalone worker: @socket.io/redis-emitter → Redis → every API
 *    instance's @socket.io/redis-adapter (see ./redis.ts).
 */
import type { ActionStatus, ActionType, AnomalyType, Severity } from "@cloudsnip/shared";

export type RealtimeEvent =
  | {
      type: "pipeline.status";
      data: {
        kind: string;
        status: "running" | "success" | "failed";
        durationMs?: number;
        stats?: Record<string, number>;
      };
    }
  | {
      type: "anomaly.detected";
      data: {
        anomalyId: string;
        resourceId: string;
        anomalyType: AnomalyType;
        severity: Severity;
        score: number;
      };
    }
  | {
      type: "action.pending";
      data: { actionId: string; resourceId: string; actionType: ActionType; policyReason: string };
    }
  | {
      type: "action.completed";
      data: {
        actionId: string;
        resourceId: string;
        actionType: ActionType;
        savingsMonthly: number;
      };
    }
  | { type: "action.updated"; data: { actionId: string; status: ActionStatus; message?: string } }
  | {
      type: "budget.alert";
      data: {
        budgetId: string;
        name: string;
        threshold: number;
        percentUsed: number;
        currentSpend: number;
        monthlyLimit: number;
      };
    }
  | {
      type: "intelligence.updated";
      data: { classified: number; wasteful: number; actionable: number; potentialSavings: number };
    }
  | {
      type: "simulation.triggered";
      data: { eventId: string; scenario: string; resourceExternalId: string };
    };

export type RealtimeEventType = RealtimeEvent["type"];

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
