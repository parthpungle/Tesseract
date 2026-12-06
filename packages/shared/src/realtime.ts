/**
 * Realtime events pushed to dashboards over Socket.IO, one room per
 * organization. Published by the pipeline, consumed by the web app.
 */
import type { ActionStatus, ActionType, AnomalyType, Severity } from "./enums";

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
