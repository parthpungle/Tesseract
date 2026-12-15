/**
 * Overview: what it costs now, where it's heading, what needs a decision,
 * and what Tesseract already did about it.
 */

import { Link } from "@tanstack/react-router";
import {
  type Action,
  type Anomaly,
  useGetAnomalyTimeline,
  useGetComplianceReport,
  useGetCostForecast,
  useGetCostTrend,
  useGetDashboardSummary,
  useGetKpis,
  useListActions,
  useListAnomalies,
} from "@tesseract/api-client";
import { ArrowRight, CheckCircle2, ChevronRight, ShieldCheck } from "lucide-react";
import { useMemo } from "react";
import { Page, PageHeader } from "@/components/app/page";
import { BarsChart, Sparkline, TimeAreaChart } from "@/components/charts";
import { ActionStatusBadge, SeverityBadge } from "@/components/domain";
import { Kpi, ScanButton, Stat } from "@/components/kpi";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { EmptyState, ErrorPanel, Skeleton, SkeletonRows } from "@/components/ui/feedback";
import {
  ago,
  count,
  duration,
  humanize,
  money,
  moneyRate,
  pct,
  percent,
  rateTick,
  shortDate,
  timeTick,
} from "@/lib/format";
import { useSession } from "@/lib/session";

const HOURS_PER_MONTH = 730;
/** Hourly actuals window and how far ahead to draw the forecast. */
const WINDOW_HOURS = 48;

export function DashboardPage() {
  const { current } = useSession();
  const summary = useGetDashboardSummary();
  const forecast = useGetCostForecast();
  const compliance = useGetComplianceReport();
  const trend = useGetCostTrend({ hours: WINDOW_HOURS });

  const s = summary.data;
  const fleetSeries = useMemo(() => sumByBucket(trend.data?.data ?? []), [trend.data]);
  const growth = forecast.data?.growthRate;

  return (
    <Page>
      <PageHeader
        title="Overview"
        description={current ? `Live cost, anomalies and actions for ${current.name}.` : undefined}
        actions={<ScanButton />}
      />

      {summary.error ? (
        <ErrorPanel
          error={summary.error}
          onRetry={() => void summary.refetch()}
          className="mx-0 mt-0 mb-4"
        />
      ) : null}

      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <Kpi
          label="Run rate"
          loading={!s}
          value={money(s ? s.currentHourlyCost * HOURS_PER_MONTH : null)}
          hint={`per month at ${moneyRate(s?.currentHourlyCost)} right now`}
          aside={<Sparkline values={fleetSeries.map((p) => p.cost)} />}
        />
        <Kpi
          label="Month-end forecast"
          loading={forecast.isPending}
          value={money(forecast.data?.projectedEomCost)}
          tone={growth != null && growth > 0.1 ? "warning" : "neutral"}
          hint={
            forecast.data?.projectedEomCost == null
              ? (forecast.data?.message ?? "Not enough history yet")
              : `${humanize(forecast.data.trend)}${growth != null ? ` · ${growth > 0 ? "+" : ""}${percent(growth, 1)}/wk` : ""}`
          }
        />
        <Kpi
          label="Savings / month"
          loading={!s}
          tone="success"
          value={money(s?.totalMonthlySavings)}
          hint={`${count(s?.actionsTaken)} actions taken`}
        />
        <Kpi
          label="Open anomalies"
          loading={!s}
          tone={s && s.openAnomalies > 0 ? "danger" : "neutral"}
          value={count(s?.openAnomalies)}
          hint={
            <Link
              to="/anomalies"
              search={{ status: "open" }}
              className="hover:text-foreground hover:underline"
            >
              {count(s?.anomalies24h)} new in 24h
            </Link>
          }
        />
        <Kpi
          label="Needs approval"
          loading={!s}
          tone={s && s.pendingApprovals > 0 ? "warning" : "neutral"}
          value={count(s?.pendingApprovals)}
          hint={
            <Link
              to="/actions"
              search={{ tab: "pending" }}
              className="hover:text-foreground hover:underline"
            >
              Review approvals
            </Link>
          }
        />
        <Kpi
          label="Compliance"
          loading={compliance.isPending}
          value={pct(compliance.data?.complianceScore)}
          tone={
            compliance.data
              ? compliance.data.complianceScore >= 90
                ? "success"
                : compliance.data.complianceScore >= 70
                  ? "warning"
                  : "danger"
              : "neutral"
          }
          hint={
            compliance.data ? `${count(compliance.data.summary.riskItems)} risk items` : undefined
          }
        />
      </div>

      <div className="mt-4 grid gap-4 xl:grid-cols-3">
        <CostTrendCard
          className="xl:col-span-2"
          fleet={fleetSeries}
          loading={trend.isPending || forecast.isPending}
          error={trend.error}
        />
        <AttentionCard />
      </div>

      <div className="mt-4 grid gap-4 xl:grid-cols-3">
        <RecentActionsCard className="xl:col-span-2" />
        <AnomalyTimelineCard />
      </div>

      <OutcomesCard />
    </Page>
  );
}

function sumByBucket(rows: { bucket: string; hourlyCost: number }[]) {
  const totals = new Map<number, number>();
  for (const r of rows) {
    const t = Date.parse(r.bucket);
    totals.set(t, (totals.get(t) ?? 0) + r.hourlyCost);
  }
  return [...totals].sort((a, b) => a[0] - b[0]).map(([t, cost]) => ({ t, cost }));
}

// ─── Cost trend + forecast ────────────────────────────────────────────────────

function CostTrendCard({
  fleet,
  loading,
  error,
  className,
}: {
  fleet: { t: number; cost: number }[];
  loading: boolean;
  error: unknown;
  className?: string;
}) {
  const forecast = useGetCostForecast();
  const data = useMemo(() => {
    const points: Record<string, unknown>[] = fleet.map((p) => ({ t: p.t, actual: p.cost }));
    const last = fleet.at(-1);
    const ahead = (forecast.data?.forecast ?? [])
      .map((f) => ({ t: Date.parse(f.ds), forecast: f.yhat, _band: [f.yhatLower, f.yhatUpper] }))
      .filter((f) => !last || (f.t > last.t && f.t <= last.t + WINDOW_HOURS * 3_600_000));
    if (last && ahead.length) {
      // Join the forecast line to the last actual point.
      points[points.length - 1] = {
        t: last.t,
        actual: last.cost,
        forecast: last.cost,
        _band: [last.cost, last.cost],
      };
    }
    return [...points, ...ahead];
  }, [fleet, forecast.data]);

  return (
    <Card className={className}>
      <CardHeader
        title="Cost rate"
        description={`Fleet $/hr, last ${WINDOW_HOURS}h and the next ${WINDOW_HOURS}h forecast with its confidence range.`}
        actions={
          <Link
            to="/costs"
            className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
          >
            Cost analytics <ChevronRight className="size-3.5" aria-hidden />
          </Link>
        }
      />
      <CardContent>
        {error ? (
          <ErrorPanel error={error} className="m-0" />
        ) : loading ? (
          <Skeleton className="h-60" />
        ) : data.length === 0 ? (
          <EmptyState
            title="No cost samples yet"
            description="Costs appear after the first collection run."
          />
        ) : (
          <TimeAreaChart
            data={data}
            xKey="t"
            series={[
              { key: "actual", label: "Actual" },
              {
                key: "forecast",
                label: "Forecast",
                dashed: true,
                color: "var(--muted-foreground)",
              },
            ]}
            band="_band"
            format={(v) => moneyRate(v)}
            axisFormat={rateTick}
            xFormat={(t) => timeTick(t, WINDOW_HOURS * 2)}
            ariaLabel="Fleet hourly cost rate over the last two days with a forecast for the next two"
          />
        )}
      </CardContent>
    </Card>
  );
}

// ─── Needs your attention ─────────────────────────────────────────────────────

function AttentionCard() {
  const pending = useListActions({ status: "pending_approval", limit: 5 });
  const open = useListAnomalies({ resolved: false, limit: 100 });
  const urgent = (open.data?.data ?? [])
    .filter((a) => a.severity === "critical" || a.severity === "high")
    .slice(0, 5);
  const loading = pending.isPending || open.isPending;
  const nothing = !loading && (pending.data?.data.length ?? 0) === 0 && urgent.length === 0;

  return (
    <Card>
      <CardHeader
        title="Needs your attention"
        description="Approvals waiting and high-severity anomalies."
      />
      {pending.error || open.error ? (
        <ErrorPanel error={pending.error ?? open.error} />
      ) : loading ? (
        <SkeletonRows rows={4} />
      ) : nothing ? (
        <EmptyState
          icon={CheckCircle2}
          title="All clear"
          description="Nothing is waiting on you right now."
        />
      ) : (
        <ul className="divide-y divide-border">
          {pending.data?.data.map((a) => (
            <PendingItem key={a.id} action={a} />
          ))}
          {urgent.map((a) => (
            <AnomalyItem key={a.id} anomaly={a} />
          ))}
        </ul>
      )}
    </Card>
  );
}

function PendingItem({ action }: { action: Action }) {
  return (
    <li>
      <Link
        to="/actions"
        search={{ tab: "pending", id: action.id }}
        className="flex items-center gap-3 px-4 py-2.5 hover:bg-surface-muted/60"
      >
        <ActionStatusBadge status={action.status} />
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium">
            {humanize(action.actionType)} · {action.resource.name ?? action.resource.externalId}
          </p>
          <p className="truncate text-xs text-muted-foreground">
            {action.policyReason ?? "Needs approval"}
          </p>
        </div>
        <span className="num text-sm text-success">{money(action.savingsMonthlyProjected)}/mo</span>
        <ChevronRight className="size-4 text-muted-foreground" aria-hidden />
      </Link>
    </li>
  );
}

function AnomalyItem({ anomaly }: { anomaly: Anomaly }) {
  return (
    <li>
      <Link
        to="/anomalies"
        search={{ id: anomaly.id }}
        className="flex items-center gap-3 px-4 py-2.5 hover:bg-surface-muted/60"
      >
        <SeverityBadge severity={anomaly.severity} />
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium">
            {humanize(anomaly.anomalyType)} · {anomaly.resource.name ?? anomaly.resource.externalId}
          </p>
          <p className="truncate text-xs text-muted-foreground">{ago(anomaly.detectedAt)}</p>
        </div>
        <ChevronRight className="size-4 text-muted-foreground" aria-hidden />
      </Link>
    </li>
  );
}

// ─── Recent actions ───────────────────────────────────────────────────────────

function RecentActionsCard({ className }: { className?: string }) {
  const actions = useListActions({ limit: 8 });
  return (
    <Card className={className}>
      <CardHeader
        title="Recent actions"
        description="What Tesseract did or proposed, newest first."
        actions={
          <Link
            to="/actions"
            search={{ tab: "history" }}
            className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
          >
            Audit trail <ChevronRight className="size-3.5" aria-hidden />
          </Link>
        }
      />
      {actions.error ? (
        <ErrorPanel error={actions.error} />
      ) : actions.isPending ? (
        <SkeletonRows rows={5} />
      ) : actions.data.data.length === 0 ? (
        <EmptyState
          icon={ShieldCheck}
          title="No actions yet"
          description="When an anomaly has a safe fix, it shows up here, either done or waiting for approval."
        />
      ) : (
        <ul className="divide-y divide-border">
          {actions.data.data.map((a) => (
            <li key={a.id}>
              <Link
                to="/actions"
                search={{ tab: a.status === "pending_approval" ? "pending" : "history", id: a.id }}
                className="grid grid-cols-[auto_1fr_auto] items-center gap-3 px-4 py-2.5 hover:bg-surface-muted/60 sm:grid-cols-[7rem_1fr_6rem_6rem]"
              >
                <ActionStatusBadge status={a.status} />
                <div className="min-w-0">
                  <p className="truncate text-sm">
                    <span className="font-medium">{humanize(a.actionType)}</span>{" "}
                    <span className="text-muted-foreground">
                      on {a.resource.name ?? a.resource.externalId}
                    </span>
                  </p>
                </div>
                <span className="num hidden text-right text-sm text-success sm:block">
                  {a.savingsMonthlyProjected ? `${money(a.savingsMonthlyProjected)}/mo` : ""}
                </span>
                <span className="text-right text-xs text-muted-foreground">
                  {ago(a.executedAt ?? a.decidedAt ?? a.requestedAt)}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

// ─── Anomaly timeline ─────────────────────────────────────────────────────────

function AnomalyTimelineCard() {
  const timeline = useGetAnomalyTimeline({ hours: 168 });
  const data = timeline.data?.data ?? [];
  return (
    <Card>
      <CardHeader
        title="Anomalies, last 7 days"
        actions={
          <Link
            to="/anomalies"
            className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
          >
            All <ArrowRight className="size-3.5" aria-hidden />
          </Link>
        }
      />
      <CardContent>
        {timeline.error ? (
          <ErrorPanel error={timeline.error} className="m-0" />
        ) : timeline.isPending ? (
          <Skeleton className="h-52" />
        ) : data.length === 0 ? (
          <EmptyState title="No anomalies this week" />
        ) : (
          <BarsChart
            data={data}
            xKey="bucket"
            series={[
              { key: "detected", label: "Detected", color: "var(--danger)" },
              { key: "resolved", label: "Resolved", color: "var(--success)" },
            ]}
            format={(v) => count(v)}
            xFormat={shortDate}
            height={208}
            integer
            ariaLabel="Anomalies detected and resolved per day over the last week"
          />
        )}
      </CardContent>
    </Card>
  );
}

// ─── Outcomes (success measures) ──────────────────────────────────────────────

function OutcomesCard() {
  const kpis = useGetKpis({ days: 30 });
  const k = kpis.data;
  return (
    <Card className="mt-4">
      <CardHeader
        title="How it's working"
        description="Last 30 days: how fast problems are found and fixed."
      />
      <CardContent>
        {kpis.error ? (
          <ErrorPanel error={kpis.error} className="m-0" />
        ) : !k ? (
          <Skeleton className="h-14" />
        ) : (
          <dl className="grid grid-cols-2 gap-4 md:grid-cols-3 xl:grid-cols-6">
            <Stat
              label="Detection latency"
              value={duration(k.detectionLatencySeconds.avg)}
              hint={`p95 ${duration(k.detectionLatencySeconds.p95)}`}
            />
            <Stat
              label="Time to fix"
              value={duration(k.timeToFixSeconds.avg)}
              hint={`p95 ${duration(k.timeToFixSeconds.p95)}`}
            />
            <Stat
              label="Approval wait"
              value={duration(k.approvalWaitSeconds.avg)}
              hint={`${count(k.approvalsExpired)} expired`}
            />
            <Stat
              label="Auto-fix rate"
              value={percent(k.autoFixRate)}
              hint={`${count(k.autoExecuted)} of ${count(k.actionsExecuted)} actions`}
            />
            <Stat
              label="False positives"
              value={percent(k.falsePositiveRate)}
              hint={`${count(k.feedbackCount)} anomalies reviewed`}
            />
            <Stat
              label="Blocked by guardrails"
              value={count(k.blockedByGuardrails)}
              hint="Protected resources left alone"
            />
          </dl>
        )}
      </CardContent>
    </Card>
  );
}
