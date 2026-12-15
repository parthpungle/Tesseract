/**
 * Live updates over Socket.IO. Events refresh the queries they affect, so
 * screens update without polling; a few also raise a toast.
 */
import type { RealtimeEvent, RealtimeEventType } from "@tesseract/shared";
import { useEffect } from "react";
import { io } from "socket.io-client";
import { toast } from "sonner";
import { create } from "zustand";
import { invalidatePaths } from "./api";
import { getAccessToken } from "./auth";
import { API_URL } from "./env";
import { humanize, money } from "./format";

type ConnectionState = "connecting" | "live" | "offline";
export const useRealtimeStatus = create<{ state: ConnectionState }>(() => ({
  state: "connecting",
}));

/** Which API paths each event makes stale. */
const AFFECTS: Record<RealtimeEventType, string[]> = {
  "pipeline.status": ["/api/dashboard", "/api/resources", "/api/costs", "/api/analytics/kpis"],
  "anomaly.detected": ["/api/anomalies", "/api/dashboard", "/api/analytics/kpis"],
  "action.pending": ["/api/actions", "/api/dashboard", "/api/anomalies"],
  "action.completed": ["/api/actions", "/api/dashboard", "/api/anomalies", "/api/resources"],
  "action.updated": ["/api/actions", "/api/dashboard", "/api/anomalies", "/api/resources"],
  "budget.alert": ["/api/budgets"],
  "intelligence.updated": ["/api/analytics", "/api/recommendations"],
  "simulation.triggered": ["/api/simulation"],
};

function notify(event: RealtimeEvent) {
  switch (event.type) {
    case "anomaly.detected":
      if (event.data.severity === "critical" || event.data.severity === "high") {
        toast.warning(`${humanize(event.data.anomalyType)} detected`, {
          description: `${humanize(event.data.severity)} severity`,
        });
      }
      break;
    case "action.pending":
      toast.info(`${humanize(event.data.actionType)} needs approval`, {
        description: event.data.policyReason,
      });
      break;
    case "action.completed":
      toast.success(`${humanize(event.data.actionType)} completed`, {
        description:
          event.data.savingsMonthly > 0
            ? `Saves ${money(event.data.savingsMonthly)}/mo`
            : undefined,
      });
      break;
    case "budget.alert":
      toast.warning(`Budget "${event.data.name}" at ${Math.round(event.data.percentUsed)}%`);
      break;
    default:
      break;
  }
}

export function useRealtime(orgId: string | null) {
  useEffect(() => {
    if (!orgId) return;
    useRealtimeStatus.setState({ state: "connecting" });
    const socket = io(API_URL || undefined, {
      transports: ["websocket"],
      // A function, so every reconnect sends a fresh token.
      auth: (cb) => {
        void getAccessToken().then((token) => cb({ token, orgId }));
      },
    });
    let connectedBefore = false;
    socket.on("connect", () => {
      useRealtimeStatus.setState({ state: "live" });
      // After a reconnect, catch up on anything missed while offline.
      if (connectedBefore) void invalidatePaths("/api/");
      connectedBefore = true;
    });
    socket.on("disconnect", () => useRealtimeStatus.setState({ state: "offline" }));
    socket.on("connect_error", () => useRealtimeStatus.setState({ state: "offline" }));
    socket.onAny((type: RealtimeEventType, data: unknown) => {
      const paths = AFFECTS[type];
      if (!paths) return;
      void invalidatePaths(...paths);
      notify({ type, data } as RealtimeEvent);
    });
    return () => {
      socket.disconnect();
    };
  }, [orgId]);
}
