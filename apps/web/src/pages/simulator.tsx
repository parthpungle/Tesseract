/**
 * Simulator: inject a known anomaly into demo data and watch the pipeline
 * detect, explain and act on it. For demos and for checking guardrails.
 */

import { Link } from "@tanstack/react-router";
import { createColumnHelper } from "@tanstack/react-table";
import {
  type SimulationEvent,
  useListScenarios,
  useListSimulationHistory,
  useRunAutoSimulation,
  useTriggerScenario,
} from "@tesseract/api-client";
import { FlaskConical, Play, Shuffle } from "lucide-react";
import { toast } from "sonner";
import { Page, PageHeader } from "@/components/app/page";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardHeader } from "@/components/ui/card";
import { DataTable } from "@/components/ui/data-table";
import { EmptyState, ErrorPanel, SkeletonRows } from "@/components/ui/feedback";
import { invalidatePaths } from "@/lib/api";
import { ago, count, dateTime, humanize } from "@/lib/format";
import { useCan } from "@/lib/session";

const col = createColumnHelper<SimulationEvent>();
const columns = [
  col.accessor("scenario", {
    header: "Scenario",
    cell: (c) => <span className="font-medium">{humanize(c.getValue())}</span>,
  }),
  col.accessor((e) => e.resourceName ?? e.resourceExternalId, {
    id: "resource",
    header: "Resource",
    cell: (c) => <span className="num text-xs">{c.getValue()}</span>,
  }),
  col.accessor("injectedPoints", {
    header: "Points",
    cell: (c) => count(c.getValue()),
    meta: { numeric: true, hideOnMobile: true },
  }),
  col.accessor("cloudActionTaken", {
    header: "Cloud action",
    cell: (c) =>
      c.getValue() ? <Badge tone="warning">Yes</Badge> : <Badge tone="outline">Data only</Badge>,
    meta: { hideOnMobile: true },
  }),
  col.accessor("triggeredBy", {
    header: "By",
    cell: (c) => humanize(c.getValue()),
    meta: { hideOnMobile: true },
  }),
  col.accessor("triggeredAt", {
    header: "When",
    cell: (c) => <span title={dateTime(c.getValue())}>{ago(c.getValue())}</span>,
    meta: { className: "whitespace-nowrap" },
  }),
];

function onQueued(message: string) {
  toast.success("Simulation queued", {
    description: `${message} The next pipeline run picks it up; watch Anomalies and Approvals.`,
  });
  void invalidatePaths("/api/simulation");
}

export function SimulatorPage() {
  const allowed = useCan("trigger", "Simulation");
  const scenarios = useListScenarios();
  const history = useListSimulationHistory({ limit: 100 });
  const trigger = useTriggerScenario({ mutation: { onSuccess: (r) => onQueued(r.message) } });
  const auto = useRunAutoSimulation({ mutation: { onSuccess: (r) => onQueued(r.message) } });

  return (
    <Page>
      <PageHeader
        title="Simulator"
        description="Inject a known problem into demo data to see detection, explanation and remediation end to end."
        actions={
          allowed ? (
            <Button variant="outline" loading={auto.isPending} onClick={() => auto.mutate()}>
              <Shuffle /> Random scenario
            </Button>
          ) : null
        }
      />

      {!allowed ? (
        <p className="mb-4 rounded-md bg-surface-muted px-3 py-2 text-sm text-muted-foreground">
          Only admins can run simulations. You can still see past runs.
        </p>
      ) : null}

      {scenarios.error ? (
        <ErrorPanel error={scenarios.error} className="mx-0" />
      ) : (
        <ul className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          {(scenarios.data?.scenarios ?? []).map((s) => (
            <li key={s.id}>
              <Card className="flex h-full flex-col gap-3 p-4">
                <div className="flex items-center gap-2">
                  <FlaskConical className="size-4 text-muted-foreground" aria-hidden />
                  <h2 className="font-medium">{humanize(s.id)}</h2>
                </div>
                <p className="flex-1 text-sm text-muted-foreground">{s.description}</p>
                {allowed ? (
                  <div>
                    <Button
                      size="sm"
                      variant="secondary"
                      loading={trigger.isPending && trigger.variables?.data.scenario === s.id}
                      disabled={trigger.isPending}
                      onClick={() => trigger.mutate({ data: { scenario: s.id } })}
                    >
                      <Play /> Run
                    </Button>
                  </div>
                ) : null}
              </Card>
            </li>
          ))}
        </ul>
      )}

      <Card className="mt-6">
        <CardHeader
          title="Past runs"
          actions={
            <Link to="/anomalies" className="text-xs text-muted-foreground hover:text-foreground">
              See anomalies
            </Link>
          }
        />
        {history.error ? (
          <ErrorPanel error={history.error} />
        ) : history.isPending ? (
          <SkeletonRows rows={4} />
        ) : (
          <DataTable
            columns={columns}
            data={history.data.data}
            initialSort={[{ id: "triggeredAt", desc: true }]}
            empty={<EmptyState icon={FlaskConical} title="No simulations yet" />}
          />
        )}
      </Card>
    </Page>
  );
}
