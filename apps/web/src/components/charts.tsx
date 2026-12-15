/**
 * Recharts wrappers in the design system: token colours, mono tick labels,
 * one tooltip style. Colours come from CSS variables, so charts follow the
 * light/dark theme without re-rendering.
 */
import type { ReactNode } from "react";
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Line,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { cn } from "@/lib/utils";

export const CHART_COLORS = [1, 2, 3, 4, 5, 6].map((i) => `var(--chart-${i})`);
export const chartColor = (i: number) => CHART_COLORS[i % CHART_COLORS.length]!;

const tick = { fontSize: 11, fontFamily: "var(--font-mono)", fill: "var(--muted-foreground)" };

type Formatter = (value: number) => string;

/** The subset of Recharts tooltip props we render (kept loose across chart types). */
interface TipProps {
  active?: boolean;
  label?: unknown;
  payload?: ReadonlyArray<{
    dataKey?: unknown;
    name?: unknown;
    value?: unknown;
    color?: string;
    payload?: { fill?: string };
  }>;
}

const tip = (p: TipProps): TipProps => ({ active: p.active, label: p.label, payload: p.payload });

function ChartTooltip({
  active,
  payload,
  label,
  format,
  labelFormat,
}: TipProps & { format: Formatter; labelFormat?: (l: string) => string }) {
  if (!active || !payload?.length) return null;
  return (
    <div className="rounded-md border border-border bg-surface px-2.5 py-2 text-xs">
      {label !== undefined ? (
        <div className="mb-1 text-muted-foreground">
          {labelFormat ? labelFormat(String(label)) : String(label)}
        </div>
      ) : null}
      <div className="grid gap-0.5">
        {payload
          .filter(
            (p) => p.value !== null && p.value !== undefined && !String(p.dataKey).startsWith("_"),
          )
          .map((p) => (
            <div key={String(p.dataKey)} className="flex items-center gap-2">
              <span
                className="size-2 rounded-full"
                style={{ background: p.color ?? p.payload?.fill }}
              />
              <span className="flex-1">{String(p.name)}</span>
              <span className="num font-medium">{format(Number(p.value))}</span>
            </div>
          ))}
      </div>
    </div>
  );
}

export interface Series {
  key: string;
  label: string;
  color?: string;
  /** Dashed line, no fill (forecasts). */
  dashed?: boolean;
}

/**
 * Time series on a real time axis (x = epoch ms), as areas (stacked or not)
 * with optional dashed series and a shaded `[lower, upper]` band.
 */
export function TimeAreaChart({
  data,
  xKey,
  series,
  format,
  axisFormat,
  xFormat,
  stacked,
  height = 240,
  band,
  ariaLabel,
}: {
  data: Record<string, unknown>[];
  xKey: string;
  series: Series[];
  format: Formatter;
  /** Shorter y-axis labels; defaults to format. */
  axisFormat?: Formatter;
  xFormat: (epochMs: number) => string;
  stacked?: boolean;
  height?: number;
  /** Key (starting with "_") holding [lower, upper] for a shaded confidence band. */
  band?: string;
  ariaLabel: string;
}) {
  return (
    <div role="img" aria-label={ariaLabel} style={{ height }}>
      <ResponsiveContainer width="100%" height="100%">
        <AreaChart data={data} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
          <CartesianGrid stroke="var(--border)" strokeDasharray="3 3" vertical={false} />
          <XAxis
            dataKey={xKey}
            type="number"
            scale="time"
            domain={["dataMin", "dataMax"]}
            tickFormatter={xFormat}
            tick={tick}
            tickLine={false}
            axisLine={false}
            minTickGap={32}
          />
          <YAxis
            tickFormatter={axisFormat ?? format}
            tick={tick}
            tickLine={false}
            axisLine={false}
            width="auto"
          />
          <Tooltip
            content={(p) => (
              <ChartTooltip
                {...tip(p as TipProps)}
                format={format}
                labelFormat={(l) => xFormat(Number(l))}
              />
            )}
            cursor={{ stroke: "var(--border-strong)" }}
          />
          {band ? (
            <Area
              dataKey={band}
              stroke="none"
              fill="var(--chart-1)"
              fillOpacity={0.1}
              isAnimationActive={false}
              activeDot={false}
              name="Range"
            />
          ) : null}
          {series.map((s, i) =>
            s.dashed ? (
              <Line
                key={s.key}
                dataKey={s.key}
                name={s.label}
                stroke={s.color ?? chartColor(i)}
                strokeDasharray="4 3"
                strokeWidth={1.5}
                dot={false}
                isAnimationActive={false}
                type="monotone"
              />
            ) : (
              <Area
                key={s.key}
                dataKey={s.key}
                name={s.label}
                stackId={stacked ? "1" : undefined}
                stroke={s.color ?? chartColor(i)}
                fill={s.color ?? chartColor(i)}
                fillOpacity={stacked ? 0.35 : 0.12}
                strokeWidth={1.5}
                type="monotone"
                isAnimationActive={false}
              />
            ),
          )}
        </AreaChart>
      </ResponsiveContainer>
    </div>
  );
}

export function BarsChart({
  data,
  xKey,
  series,
  format,
  axisFormat,
  xFormat,
  stacked,
  height = 220,
  integer,
  ariaLabel,
}: {
  data: Record<string, unknown>[];
  xKey: string;
  series: Series[];
  format: Formatter;
  /** Shorter y-axis labels; defaults to format. */
  axisFormat?: Formatter;
  xFormat: (v: string) => string;
  stacked?: boolean;
  height?: number;
  /** Whole-number y-axis (counts). */
  integer?: boolean;
  ariaLabel: string;
}) {
  return (
    <div role="img" aria-label={ariaLabel} style={{ height }}>
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={data} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
          <CartesianGrid stroke="var(--border)" strokeDasharray="3 3" vertical={false} />
          <XAxis
            dataKey={xKey}
            tickFormatter={xFormat}
            tick={tick}
            tickLine={false}
            axisLine={false}
            minTickGap={16}
          />
          <YAxis
            tickFormatter={axisFormat ?? format}
            tick={tick}
            tickLine={false}
            axisLine={false}
            width="auto"
            allowDecimals={!integer}
          />
          <Tooltip
            content={(p) => (
              <ChartTooltip {...tip(p as TipProps)} format={format} labelFormat={xFormat} />
            )}
            cursor={{ fill: "var(--surface-muted)" }}
          />
          {series.map((s, i) => (
            <Bar
              key={s.key}
              dataKey={s.key}
              name={s.label}
              stackId={stacked ? "1" : undefined}
              fill={s.color ?? chartColor(i)}
              radius={stacked ? 0 : [3, 3, 0, 0]}
              isAnimationActive={false}
              maxBarSize={28}
            />
          ))}
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

/** Donut with a legend list beside it (values always readable as text). */
export function DonutChart({
  data,
  format,
  center,
  ariaLabel,
}: {
  data: { label: string; value: number }[];
  format: Formatter;
  center?: ReactNode;
  ariaLabel: string;
}) {
  const total = data.reduce((s, d) => s + d.value, 0);
  return (
    <div className="flex flex-col items-center gap-4 sm:flex-row">
      <div role="img" aria-label={ariaLabel} className="relative size-40 shrink-0">
        <ResponsiveContainer width="100%" height="100%">
          <PieChart>
            <Pie
              data={data}
              dataKey="value"
              nameKey="label"
              innerRadius="68%"
              outerRadius="100%"
              strokeWidth={2}
              stroke="var(--surface)"
              isAnimationActive={false}
            >
              {data.map((d, i) => (
                <Cell key={d.label} fill={chartColor(i)} />
              ))}
            </Pie>
            <Tooltip content={(p) => <ChartTooltip {...tip(p as TipProps)} format={format} />} />
          </PieChart>
        </ResponsiveContainer>
        {center ? (
          <div className="pointer-events-none absolute inset-0 grid place-items-center text-center">
            {center}
          </div>
        ) : null}
      </div>
      <ul className="grid w-full gap-1.5 text-sm">
        {data.map((d, i) => (
          <li key={d.label} className="flex items-center gap-2">
            <span className="size-2.5 shrink-0 rounded-sm" style={{ background: chartColor(i) }} />
            <span className="flex-1 truncate">{d.label}</span>
            <span className="num text-muted-foreground">
              {total > 0 ? `${Math.round((d.value / total) * 100)}%` : ""}
            </span>
            <span className="num w-24 text-right">{format(d.value)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Tiny trend line for KPI cards. Decorative: the card states the value. */
export function Sparkline({
  values,
  tone = "accent",
  className,
}: {
  values: number[];
  tone?: "accent" | "danger" | "success";
  className?: string;
}) {
  if (values.length < 2) return null;
  const color =
    tone === "danger" ? "var(--danger)" : tone === "success" ? "var(--success)" : "var(--accent)";
  const data = values.map((v, i) => ({ i, v }));
  return (
    <div className={cn("h-8 w-24", className)} aria-hidden>
      <ResponsiveContainer width="100%" height="100%">
        <AreaChart data={data} margin={{ top: 2, right: 0, bottom: 2, left: 0 }}>
          <Area
            dataKey="v"
            stroke={color}
            fill={color}
            fillOpacity={0.12}
            strokeWidth={1.5}
            type="monotone"
            isAnimationActive={false}
          />
        </AreaChart>
      </ResponsiveContainer>
    </div>
  );
}

/**
 * Day × hour heatmap as a CSS grid (7 rows × 24 columns). Each cell carries
 * its count as an accessible label; intensity is a mix of the tone colour.
 */
export function Heatmap({
  cells,
  maxCount,
  rowLabels,
  ariaLabel,
  describe,
}: {
  cells: { row: number; col: number; count: number }[];
  maxCount: number;
  rowLabels: string[];
  ariaLabel: string;
  describe: (row: number, col: number, count: number) => string;
}) {
  const grid = new Map(cells.map((c) => [`${c.row}:${c.col}`, c.count]));
  return (
    <figure aria-label={ariaLabel} className="overflow-x-auto">
      <div className="grid min-w-[560px] grid-cols-[2.5rem_repeat(24,minmax(0,1fr))] gap-[3px]">
        {rowLabels.map((label, row) => (
          <div key={label} className="contents">
            <div className="eyebrow self-center pr-1">{label}</div>
            {Array.from({ length: 24 }, (_, col) => {
              const count = grid.get(`${row}:${col}`) ?? 0;
              const strength = maxCount > 0 ? count / maxCount : 0;
              return (
                <div
                  // biome-ignore lint/suspicious/noArrayIndexKey: fixed 24-hour grid.
                  key={col}
                  role="img"
                  aria-label={describe(row, col, count)}
                  title={describe(row, col, count)}
                  className="aspect-square rounded-[3px]"
                  style={{
                    background:
                      count === 0
                        ? "var(--surface-muted)"
                        : `color-mix(in oklch, var(--danger) ${Math.round(20 + strength * 80)}%, var(--surface-muted))`,
                  }}
                />
              );
            })}
          </div>
        ))}
        <div />
        {Array.from({ length: 24 }, (_, h) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: fixed hour axis.
          <div key={h} className="num text-center text-[10px] text-muted-foreground" aria-hidden>
            {h % 6 === 0 ? String(h).padStart(2, "0") : ""}
          </div>
        ))}
      </div>
    </figure>
  );
}
