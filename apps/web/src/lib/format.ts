/**
 * Display formatting. Every number on screen goes through here so units,
 * precision and empty values read the same everywhere.
 */
import { formatDistanceToNowStrict } from "date-fns";

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const usdCompact = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  notation: "compact",
  // Currency defaults to 2 minimum digits, which newer runtimes clamp to 1 ("$250.0K").
  minimumFractionDigits: 0,
  maximumFractionDigits: 1,
});
const integer = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });

export const EMPTY = "—";

const isNum = (n: number | null | undefined): n is number =>
  typeof n === "number" && Number.isFinite(n);

/** $1,234.56; amounts of $100k and more are compact ($123.4K). */
export function money(n: number | null | undefined, opts: { compact?: boolean } = {}): string {
  if (!isNum(n)) return EMPTY;
  return opts.compact || Math.abs(n) >= 100_000 ? usdCompact.format(n) : usd.format(n);
}

/** Hourly rates need more precision than monthly totals: $0.0335/hr. */
export function moneyRate(n: number | null | undefined, unit = "hr"): string {
  if (!isNum(n)) return EMPTY;
  const digits = Math.abs(n) < 1 ? 4 : 2;
  return `$${n.toFixed(digits)}/${unit}`;
}

export function count(n: number | null | undefined): string {
  return isNum(n) ? integer.format(n) : EMPTY;
}

/** 0..1 → "42%". */
export function percent(ratio: number | null | undefined, digits = 0): string {
  return isNum(ratio) ? `${(ratio * 100).toFixed(digits)}%` : EMPTY;
}

/** Already a percentage (0..100) → "42%". */
export function pct(n: number | null | undefined, digits = 0): string {
  return isNum(n) ? `${n.toFixed(digits)}%` : EMPTY;
}

/** Seconds → "45s", "12m", "3.2h", "2.1d". */
export function duration(seconds: number | null | undefined): string {
  if (!isNum(seconds)) return EMPTY;
  if (seconds < 60) return `${Math.round(seconds)}s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
  if (seconds < 86_400) return `${(seconds / 3600).toFixed(1)}h`;
  return `${(seconds / 86_400).toFixed(1)}d`;
}

export function ago(iso: string | Date | null | undefined): string {
  if (!iso) return EMPTY;
  return formatDistanceToNowStrict(new Date(iso), { addSuffix: true });
}

export function dateTime(iso: string | Date | null | undefined): string {
  if (!iso) return EMPTY;
  return new Date(iso).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** snake_case / SCREAMING_CASE / camelCase → "Sentence case". */
export function humanize(value: string | null | undefined): string {
  if (!value) return EMPTY;
  const words = value
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim()
    .toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Axis tick for time series: "14:00" within two days, else "Dec 5". */
export function timeTick(epochMs: number, spanHours: number): string {
  const d = new Date(epochMs);
  return spanHours <= 48
    ? d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
    : d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** "Dec 5" for day buckets. */
export function shortDate(iso: string | number | Date): string {
  return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** Short axis label for a $/hr rate: "$0.45", "$12". */
export function rateTick(n: number): string {
  return Math.abs(n) >= 10 ? `$${Math.round(n)}` : `$${n.toFixed(2)}`;
}
