/**
 * Anomalies: when they happen (timeline + heatmap), the filterable list, and
 * a detail sheet with the plain-language explanation and feedback.
 */

import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { createColumnHelper } from "@tanstack/react-table";
import {
  type Anomaly,
  useGetAnomalyHeatmap,
  useGetAnomalyTimeline,
  useListAnomalies,
  useSetAnomalyFeedback,
} from "@tesseract/api-client";
import { Severity } from "@tesseract/shared";
import { ArrowRight, CheckCircle2, Radar, ThumbsDown, ThumbsUp } from "lucide-react";
import { toast } from "sonner";
import { Page, PageHeader } from "@/components/app/page";
import { BarsChart, Heatmap } from "@/components/charts";
import {
  ActionStatusBadge,
  KeyValues,
  ResourceCell,
  SeverityBadge,
  SheetSection,
} from "@/components/domain";
import { ScanButton } from "@/components/kpi";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { DataTable } from "@/components/ui/data-table";
import { Sheet } from "@/components/ui/dialog";
import { EmptyState, ErrorPanel, Skeleton, SkeletonRows } from "@/components/ui/feedback";
import { Label, Select } from "@/components/ui/form";
import { invalidatePaths } from "@/lib/api";
import { ago, count, dateTime, humanize, money, shortDate } from "@/lib/format";
import { useCan } from "@/lib/session";
import { cn } from "@/lib/utils";

type Status = "open" | "resolved" | "all";
const STATUSES: { value: Status; label: string }[] = [
  { value: "open", label: "Open" },
  { value: "resolved", label: "Resolved" },
  { value: "all", label: "All" },
];
const SEVERITY_RANK: Record<string, number> = { low: 0, medium: 1, high: 2, critical: 3 };
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

const col = createColumnHelper<Anomaly>();
const columns = [
  col.accessor((a) => SEVERITY_RANK[a.severity] ?? 0, {
    id: "severity",
    header: "Severity",
    cell: (c) => <SeverityBadge severity={c.row.original.severity} />,
    meta: { className: "w-28" },
  }),
  col.accessor("anomalyType", {
    header: "Anomaly",
    cell: (c) => (
      <div className="min-w-0 max-w-xs xl:max-w-md">
        <div className="font-medium">{humanize(c.getValue())}</div>
        {c.row.original.description ? (
          <div className="truncate text-xs text-muted-foreground">{c.row.original.description}</div>
        ) : null}
      </div>
    ),
  }),
  col.accessor((a) => a.resource.name ?? a.resource.externalId, {
    id: "resource",
    header: "Resource",
    cell: (c) => (
      <ResourceCell
        name={c.row.original.resource.name}
        externalId={c.row.original.resource.externalId}
        resourceType={c.row.original.resource.resourceType}
      />
    ),
  }),
  col.accessor("score", {
    header: "Score",
    cell: (c) => c.getValue().toFixed(2),
    meta: { numeric: true, hideOnMobile: true },
  }),
  col.accessor((a) => a.action?.status ?? "", {
    id: "action",
    header: "Action",
    cell: (c) => {
      const action = c.row.original.action;
      return action ? (
        <ActionStatusBadge status={action.status} />
      ) : (
        <span className="text-muted-foreground">None</span>
      );
    },
    meta: { hideOnMobile: true },
  }),
  col.accessor("detectedAt", {
    header: "Detected",
    cell: (c) => <span title={dateTime(c.getValue())}>{ago(c.getValue())}</span>,
    meta: { className: "whitespace-nowrap" },
  }),
];

export function AnomaliesPage() {
  const search = useSearch({ from: "/app/anomalies" });
  const navigate = useNavigate({ from: "/anomalies" });
  const status: Status = search.status ?? "open";

  const list = useListAnomalies({
    limit: 200,
    severity: search.severity,
    resolved: status === "all" ? undefined : status === "resolved",
  });
  const rows = list.data?.data ?? [];

  // The open anomaly may be outside the current filter (e.g. linked from the dashboard).
  const inList = rows.find((a) => a.id === search.id);
  const fallback = useListAnomalies(
    { limit: 200 },
    { query: { enabled: Boolean(search.id && list.data && !inList) } },
  );
  const selected = inList ?? fallback.data?.data.find((a) => a.id === search.id) ?? null;

  const setSearch = (next: Partial<typeof search>) =>
    void navigate({ search: (prev) => ({ ...prev, ...next }), replace: true });

  return (
    <Page>
      <PageHeader
        title="Anomalies"
        description="Unusual cost or usage, explained in plain language. Mark false alarms so detection learns."
        actions={<ScanButton />}
      />

      <div className="grid gap-4 xl:grid-cols-2">
        <TimelineCard />
        <HeatmapCard />
      </div>

      <Card className="mt-4">
        <div className="flex flex-wrap items-center gap-3 border-b border-border px-4 py-3">
          <fieldset className="flex rounded-md border border-border p-0.5" aria-label="Status">
            {STATUSES.map((s) => (
              <button
                key={s.value}
                type="button"
                aria-pressed={status === s.value}
                onClick={() => setSearch({ status: s.value === "open" ? undefined : s.value })}
                className={cn(
                  "rounded-sm px-2.5 py-1 text-xs font-medium text-muted-foreground hover:text-foreground",
                  status === s.value && "bg-surface-muted text-foreground",
                )}
              >
                {s.label}
              </button>
            ))}
          </fieldset>
          <div className="flex items-center gap-2">
            <Label htmlFor="severity" className="text-xs text-muted-foreground">
              Severity
            </Label>
            <Select
              id="severity"
              className="h-7 w-32 text-xs"
              value={search.severity ?? ""}
              onChange={(e) =>
                setSearch({ severity: e.target.value ? Severity.parse(e.target.value) : undefined })
              }
            >
              <option value="">Any</option>
              {Severity.options.map((s) => (
                <option key={s} value={s}>
                  {humanize(s)}
                </option>
              ))}
            </Select>
          </div>
          <span className="num ml-auto text-xs text-muted-foreground">
            {list.data ? `${count(rows.length)}${rows.length === 200 ? "+" : ""} shown` : ""}
          </span>
        </div>
        {list.error ? (
          <ErrorPanel error={list.error} onRetry={() => void list.refetch()} />
        ) : list.isPending ? (
          <SkeletonRows rows={8} />
        ) : (
          <DataTable
            columns={columns}
            data={rows}
            getRowId={(a) => a.id}
            selectedId={search.id}
            onRowClick={(a) => setSearch({ id: a.id })}
            rowLabel={(a) =>
              `Open ${humanize(a.anomalyType)} on ${a.resource.name ?? a.resource.externalId}`
            }
            initialSort={[{ id: "detectedAt", desc: true }]}
            empty={
              <EmptyState
                icon={status === "open" ? CheckCircle2 : Radar}
                title={status === "open" ? "No open anomalies" : "Nothing matches these filters"}
                description={
                  status === "open"
                    ? "Everything looks normal. Detection runs every few minutes."
                    : "Try another status or severity."
                }
              />
            }
          />
        )}
      </Card>

      <AnomalySheet
        anomaly={selected}
        open={Boolean(search.id)}
        onClose={() => setSearch({ id: undefined })}
      />
    </Page>
  );
}

// ─── Charts ───────────────────────────────────────────────────────────────────

function TimelineCard() {
  const timeline = useGetAnomalyTimeline({ hours: 168 });
  return (
    <Card>
      <CardHeader title="Detected vs resolved" description="Per day, last 7 days." />
      <CardContent>
        {timeline.error ? (
          <ErrorPanel error={timeline.error} className="m-0" />
        ) : timeline.isPending ? (
          <Skeleton className="h-48" />
        ) : (
          <BarsChart
            data={timeline.data.data}
            xKey="bucket"
            series={[
              { key: "detected", label: "Detected", color: "var(--danger)" },
              { key: "resolved", label: "Resolved", color: "var(--success)" },
            ]}
            format={(v) => count(v)}
            xFormat={shortDate}
            height={192}
            integer
            ariaLabel="Anomalies detected and resolved per day over the last week"
          />
        )}
      </CardContent>
    </Card>
  );
}

function HeatmapCard() {
  const heatmap = useGetAnomalyHeatmap();
  return (
    <Card>
      <CardHeader
        title="When anomalies happen"
        description="Day of week × hour (UTC), last 7 days."
      />
      <CardContent>
        {heatmap.error ? (
          <ErrorPanel error={heatmap.error} className="m-0" />
        ) : heatmap.isPending ? (
          <Skeleton className="h-48" />
        ) : (
          <Heatmap
            cells={heatmap.data.cells.map((c) => ({
              row: c.dayIndex,
              col: c.hour,
              count: c.count,
            }))}
            maxCount={heatmap.data.maxCount}
            rowLabels={DAYS}
            ariaLabel="Anomaly count by day of week and hour"
            describe={(row, col, n) =>
              `${DAYS[row]} ${String(col).padStart(2, "0")}:00 UTC: ${n} ${n === 1 ? "anomaly" : "anomalies"}`
            }
          />
        )}
      </CardContent>
    </Card>
  );
}

// ─── Detail sheet ─────────────────────────────────────────────────────────────

function AnomalySheet({
  anomaly,
  open,
  onClose,
}: {
  anomaly: Anomaly | null;
  open: boolean;
  onClose: () => void;
}) {
  return (
    <Sheet
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title={anomaly ? (anomaly.explanation?.headline ?? humanize(anomaly.anomalyType)) : "Anomaly"}
      description={
        anomaly
          ? `${anomaly.resource.name ?? anomaly.resource.externalId} · detected ${ago(anomaly.detectedAt)}`
          : undefined
      }
    >
      {anomaly ? <AnomalyDetail anomaly={anomaly} /> : <SkeletonRows rows={6} />}
    </Sheet>
  );
}

function AnomalyDetail({ anomaly }: { anomaly: Anomaly }) {
  const e = anomaly.explanation;
  const metrics = Object.entries(anomaly.metricSnapshot);
  return (
    <div>
      <div className="mb-4 flex flex-wrap gap-1.5">
        <SeverityBadge severity={anomaly.severity} />
        <Badge tone={anomaly.resolved ? "success" : "outline"}>
          {anomaly.resolved ? "Resolved" : "Open"}
        </Badge>
        <Badge tone="outline">{humanize(anomaly.anomalyType)}</Badge>
      </div>

      {e ? (
        <SheetSection title="Explanation">
          <dl className="grid gap-3 text-sm">
            {(
              [
                ["What happened", e.whatHappened],
                ["Why it matters", e.whyItMatters],
                ["What we did", e.whatWeDid],
                ["Impact", e.impact],
                ["Confidence", e.confidenceStatement],
              ] as const
            ).map(([label, text]) => (
              <div key={label}>
                <dt className="font-medium">{label}</dt>
                <dd className="mt-0.5 text-muted-foreground">{text}</dd>
              </div>
            ))}
          </dl>
        </SheetSection>
      ) : anomaly.description ? (
        <SheetSection title="Description">
          <p className="text-sm">{anomaly.description}</p>
        </SheetSection>
      ) : null}

      {anomaly.action ? (
        <SheetSection title="Remediation">
          <Link
            to="/actions"
            search={{
              tab: anomaly.action.status === "pending_approval" ? "pending" : "history",
              id: anomaly.action.id,
            }}
            className="flex items-center gap-3 rounded-md border border-border px-3 py-2.5 hover:bg-surface-muted/60"
          >
            <ActionStatusBadge status={anomaly.action.status} />
            <span className="flex-1 text-sm font-medium">
              {humanize(anomaly.action.actionType)}
            </span>
            {anomaly.action.savingsMonthlyProjected ? (
              <span className="num text-sm text-success">
                {money(anomaly.action.savingsMonthlyProjected)}/mo
              </span>
            ) : null}
            <ArrowRight className="size-4 text-muted-foreground" aria-hidden />
          </Link>
        </SheetSection>
      ) : null}

      <SheetSection title="Details">
        <KeyValues
          items={[
            [
              "Resource",
              <ResourceCell
                key="r"
                name={anomaly.resource.name}
                externalId={anomaly.resource.externalId}
                resourceType={anomaly.resource.resourceType}
              />,
            ],
            ["Detected", dateTime(anomaly.detectedAt)],
            ["Anomaly score", anomaly.score.toFixed(3)],
            ...(anomaly.resolved
              ? ([
                  [
                    "Resolved",
                    `${dateTime(anomaly.resolvedAt)}${anomaly.resolvedBy ? ` by ${anomaly.resolvedBy}` : ""}`,
                  ],
                ] as [string, string][])
              : []),
          ]}
        />
      </SheetSection>

      {metrics.length ? (
        <SheetSection title="Metrics at detection">
          <KeyValues
            items={metrics.map(([k, v]) => [
              humanize(k),
              <span key={k} className="num">
                {formatMetric(v)}
              </span>,
            ])}
          />
        </SheetSection>
      ) : null}

      <FeedbackSection anomaly={anomaly} />
    </div>
  );
}

function formatMetric(v: number) {
  return Number.isInteger(v) ? count(v) : v.toFixed(Math.abs(v) < 1 ? 4 : 2);
}

function FeedbackSection({ anomaly }: { anomaly: Anomaly }) {
  const allowed = useCan("update", "Anomaly");
  const feedback = useSetAnomalyFeedback({
    mutation: {
      onSuccess: (_res, { data }) => {
        toast.success(
          data.feedback === "not_an_issue"
            ? "Marked as not an issue"
            : data.feedback === "confirmed"
              ? "Confirmed as a real issue"
              : "Feedback cleared",
        );
        void invalidatePaths("/api/anomalies", "/api/analytics/kpis");
      },
    },
  });
  const current = anomaly.feedback;
  const send = (value: "confirmed" | "not_an_issue") =>
    feedback.mutate({ id: anomaly.id, data: { feedback: current === value ? null : value } });

  return (
    <SheetSection title="Was this a real problem?">
      {allowed ? (
        <>
          <div className="flex flex-wrap gap-2">
            <Button
              variant={current === "confirmed" ? "primary" : "outline"}
              size="sm"
              aria-pressed={current === "confirmed"}
              disabled={feedback.isPending}
              onClick={() => send("confirmed")}
            >
              <ThumbsUp /> Yes, real issue
            </Button>
            <Button
              variant={current === "not_an_issue" ? "primary" : "outline"}
              size="sm"
              aria-pressed={current === "not_an_issue"}
              disabled={feedback.isPending}
              onClick={() => send("not_an_issue")}
            >
              <ThumbsDown /> Not an issue
            </Button>
          </div>
          <p className="mt-2 text-xs text-muted-foreground">
            Feedback feeds the false-positive rate and tunes future detection. Click again to clear
            it.
          </p>
        </>
      ) : (
        <p className="text-sm text-muted-foreground">
          {current ? `Marked: ${humanize(current)}.` : "No feedback yet."} Approvers and admins can
          give feedback.
        </p>
      )}
    </SheetSection>
  );
}
