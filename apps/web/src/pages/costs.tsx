/** Cost analytics: rate by resource type, forecast, by service, daily and by label. */

import { useNavigate, useSearch } from "@tanstack/react-router";
import {
  useGetCostByLabel,
  useGetCostByService,
  useGetCostForecast,
  useGetCostTrend,
  useGetDailyCost,
  useGetDashboardSummary,
} from "@tesseract/api-client";
import { useMemo } from "react";
import { Page, PageHeader } from "@/components/app/page";
import { BarsChart, DonutChart, TimeAreaChart } from "@/components/charts";
import { Kpi } from "@/components/kpi";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { EmptyState, ErrorPanel, Skeleton } from "@/components/ui/feedback";
import {
  count,
  humanize,
  money,
  moneyRate,
  percent,
  rateTick,
  shortDate,
  timeTick,
} from "@/lib/format";
import { cn } from "@/lib/utils";

const RANGES = [
  { hours: 24, label: "24h" },
  { hours: 72, label: "3d" },
  { hours: 168, label: "7d" },
] as const;

/** Rows of (key, series, value) → one object per key with a column per series. */
function pivot<T>(
  rows: T[],
  key: (r: T) => string | number,
  series: (r: T) => string,
  value: (r: T) => number,
) {
  const out = new Map<string | number, Record<string, unknown>>();
  const names = new Set<string>();
  for (const r of rows) {
    const k = key(r);
    const s = series(r);
    names.add(s);
    const row = out.get(k) ?? { k };
    row[s] = ((row[s] as number | undefined) ?? 0) + value(r);
    out.set(k, row);
  }
  return { data: [...out.values()], series: [...names].sort() };
}

export function CostsPage() {
  const search = useSearch({ from: "/app/costs" });
  const navigate = useNavigate({ from: "/costs" });
  const hours = search.hours ?? 72;

  const summary = useGetDashboardSummary();
  const forecast = useGetCostForecast();
  const trend = useGetCostTrend({ hours });

  const byType = useMemo(() => {
    const p = pivot(
      trend.data?.data ?? [],
      (r) => Date.parse(r.bucket),
      (r) => r.resourceType,
      (r) => r.hourlyCost,
    );
    return { data: p.data.sort((a, b) => (a.k as number) - (b.k as number)), series: p.series };
  }, [trend.data]);

  const forecastData = useMemo(
    () =>
      (forecast.data?.forecast ?? []).map((f) => ({
        t: Date.parse(f.ds),
        forecast: f.yhat,
        _band: [f.yhatLower, f.yhatUpper],
      })),
    [forecast.data],
  );
  const f = forecast.data;

  return (
    <Page>
      <PageHeader
        title="Cost analytics"
        description="Where the money goes and where it's heading."
        actions={
          <fieldset className="flex rounded-md border border-border p-0.5" aria-label="Time range">
            {RANGES.map((r) => (
              <button
                key={r.hours}
                type="button"
                aria-pressed={hours === r.hours}
                onClick={() =>
                  void navigate({
                    search: { hours: r.hours === 72 ? undefined : r.hours },
                    replace: true,
                  })
                }
                className={cn(
                  "rounded-sm px-2.5 py-1 text-xs font-medium text-muted-foreground hover:text-foreground",
                  hours === r.hours && "bg-surface-muted text-foreground",
                )}
              >
                {r.label}
              </button>
            ))}
          </fieldset>
        }
      />

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Kpi
          label="Current rate"
          loading={summary.isPending}
          value={moneyRate(summary.data?.currentHourlyCost)}
          hint={`${count(summary.data?.activeResources)} active resources`}
        />
        <Kpi
          label="Next 24h"
          loading={forecast.isPending}
          value={money(f?.next24hCost)}
          hint="forecast"
        />
        <Kpi
          label="Next 7 days"
          loading={forecast.isPending}
          value={money(f?.next7dCost)}
          hint="forecast"
        />
        <Kpi
          label="Month-end"
          loading={forecast.isPending}
          value={money(f?.projectedEomCost)}
          hint={
            f?.growthRate != null
              ? `${humanize(f.trend)} · ${f.growthRate > 0 ? "+" : ""}${percent(f.growthRate, 1)}/wk`
              : (f?.message ?? "projected")
          }
        />
      </div>

      <div className="mt-4 grid gap-4 xl:grid-cols-2">
        <Card>
          <CardHeader title="Cost rate by resource type" description="Fleet $/hr, stacked." />
          <CardContent>
            {trend.error ? (
              <ErrorPanel error={trend.error} className="m-0" />
            ) : trend.isPending ? (
              <Skeleton className="h-60" />
            ) : byType.data.length === 0 ? (
              <EmptyState title="No cost samples in this range" />
            ) : (
              <TimeAreaChart
                data={byType.data}
                xKey="k"
                stacked
                series={byType.series.map((s) => ({ key: s, label: humanize(s) }))}
                format={(v) => moneyRate(v)}
                axisFormat={rateTick}
                xFormat={(t) => timeTick(t, hours)}
                ariaLabel="Hourly cost rate per resource type"
              />
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader
            title="7-day forecast"
            description={f?.method ? `Fleet $/hr · ${f.method}` : "Fleet $/hr"}
          />
          <CardContent>
            {forecast.error ? (
              <ErrorPanel error={forecast.error} className="m-0" />
            ) : forecast.isPending ? (
              <Skeleton className="h-60" />
            ) : forecastData.length === 0 ? (
              <EmptyState title="Not enough history to forecast" description={f?.message} />
            ) : (
              <TimeAreaChart
                data={forecastData}
                xKey="t"
                band="_band"
                series={[{ key: "forecast", label: "Forecast", dashed: true }]}
                format={(v) => moneyRate(v)}
                axisFormat={rateTick}
                xFormat={(t) => timeTick(t, 168)}
                ariaLabel="Forecast of the fleet hourly cost rate for the next 7 days with its confidence range"
              />
            )}
          </CardContent>
        </Card>
      </div>

      <div className="mt-4 grid gap-4 xl:grid-cols-3">
        <ByServiceCard />
        <DailyCard className="xl:col-span-2" />
      </div>

      <ByLabelCard />
    </Page>
  );
}

function ByServiceCard() {
  const q = useGetCostByService();
  const data = (q.data?.data ?? [])
    .map((d) => ({ label: d.service, value: d.total }))
    .sort((a, b) => b.value - a.value);
  const total = data.reduce((s, d) => s + d.value, 0);
  return (
    <Card>
      <CardHeader title="By service" description="Billed cost, last 7 days." />
      <CardContent>
        {q.error ? (
          <ErrorPanel error={q.error} className="m-0" />
        ) : q.isPending ? (
          <Skeleton className="h-40" />
        ) : data.length === 0 ? (
          <EmptyState title="No billing data yet" />
        ) : (
          <DonutChart
            data={data}
            format={(v) => money(v)}
            ariaLabel="Cost split by service"
            center={
              <div>
                <div className="num text-sm font-medium">{money(total, { compact: true })}</div>
                <div className="eyebrow">total</div>
              </div>
            }
          />
        )}
      </CardContent>
    </Card>
  );
}

function DailyCard({ className }: { className?: string }) {
  const q = useGetDailyCost();
  const p = useMemo(() => {
    const out = pivot(
      q.data?.data ?? [],
      (r) => r.day,
      (r) => r.service,
      (r) => r.cost,
    );
    return {
      data: out.data.sort((a, b) => String(a.k).localeCompare(String(b.k))),
      series: out.series,
    };
  }, [q.data]);
  return (
    <Card className={className}>
      <CardHeader title="Daily cost" description="Per service, last 30 days." />
      <CardContent>
        {q.error ? (
          <ErrorPanel error={q.error} className="m-0" />
        ) : q.isPending ? (
          <Skeleton className="h-56" />
        ) : p.data.length === 0 ? (
          <EmptyState title="No daily costs yet" />
        ) : (
          <BarsChart
            data={p.data}
            xKey="k"
            stacked
            series={p.series.map((s) => ({ key: s, label: s }))}
            format={(v) => money(v, { compact: v >= 1000 })}
            xFormat={shortDate}
            ariaLabel="Daily cost per service"
          />
        )}
      </CardContent>
    </Card>
  );
}

function ByLabelCard() {
  const q = useGetCostByLabel();
  const rows = [...(q.data?.data ?? [])].sort((a, b) => b.monthlyCost - a.monthlyCost);
  const max = rows[0]?.monthlyCost ?? 0;
  return (
    <Card className="mt-4">
      <CardHeader
        title="By label"
        description="Monthly run rate grouped by resource label. Unlabelled spend can't be charged back."
      />
      {q.error ? (
        <ErrorPanel error={q.error} />
      ) : q.isPending ? (
        <Skeleton className="m-4 h-32" />
      ) : rows.length === 0 ? (
        <EmptyState title="No labelled resources" />
      ) : (
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-border">
              <th scope="col" className="eyebrow px-4 py-2 text-left font-normal">
                Label
              </th>
              <th scope="col" className="eyebrow px-4 py-2 text-right font-normal">
                Resources
              </th>
              <th scope="col" className="eyebrow px-4 py-2 text-right font-normal">
                Monthly
              </th>
              <th scope="col" className="hidden w-1/3 px-4 py-2 md:table-cell">
                <span className="sr-only">Share</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.label} className="border-b border-border last:border-0">
                <td className="num px-4 py-[var(--row-y)] text-xs">{r.label}</td>
                <td className="num px-4 py-[var(--row-y)] text-right">{count(r.count)}</td>
                <td className="num px-4 py-[var(--row-y)] text-right">{money(r.monthlyCost)}</td>
                <td className="hidden px-4 py-[var(--row-y)] md:table-cell" aria-hidden>
                  <div
                    className="h-1.5 rounded-full bg-chart-1"
                    style={{ width: `${max ? (r.monthlyCost / max) * 100 : 0}%` }}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Card>
  );
}
