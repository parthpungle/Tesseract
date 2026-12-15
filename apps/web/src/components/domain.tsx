/**
 * Domain badges. Severity and status always pair colour with an icon and
 * text, so nothing relies on colour alone.
 */
import type { ActionStatus, Severity } from "@tesseract/shared";
import {
  AlertOctagon,
  AlertTriangle,
  Ban,
  CheckCircle2,
  CircleDashed,
  Clock,
  Info,
  Loader2,
  type LucideIcon,
  RotateCcw,
  Undo2,
  XCircle,
} from "lucide-react";
import type { ReactNode } from "react";
import { humanize } from "@/lib/format";
import { cn } from "@/lib/utils";
import { Badge, type BadgeTone } from "./ui/badge";
import { Tooltip } from "./ui/menu";

const SEVERITY: Record<Severity, { tone: BadgeTone; icon: LucideIcon }> = {
  critical: { tone: "danger", icon: AlertOctagon },
  high: { tone: "danger", icon: AlertTriangle },
  medium: { tone: "warning", icon: AlertTriangle },
  low: { tone: "info", icon: Info },
};

export function SeverityBadge({ severity }: { severity: Severity }) {
  const { tone, icon: Icon } = SEVERITY[severity];
  return (
    <Badge tone={tone}>
      <Icon aria-hidden />
      {humanize(severity)}
    </Badge>
  );
}

const STATUS: Record<ActionStatus, { tone: BadgeTone; icon: LucideIcon; label?: string }> = {
  pending: { tone: "neutral", icon: CircleDashed },
  pending_approval: { tone: "warning", icon: Clock, label: "Needs approval" },
  approved: { tone: "accent", icon: CheckCircle2 },
  executing: { tone: "info", icon: Loader2, label: "Running" },
  success: { tone: "success", icon: CheckCircle2, label: "Done" },
  failed: { tone: "danger", icon: XCircle },
  rejected: { tone: "neutral", icon: Ban },
  expired: { tone: "neutral", icon: Clock },
  rolled_back: { tone: "outline", icon: Undo2, label: "Rolled back" },
  dry_run: { tone: "outline", icon: RotateCcw, label: "Dry run" },
};

export function ActionStatusBadge({ status }: { status: ActionStatus }) {
  const { tone, icon: Icon, label } = STATUS[status];
  return (
    <Badge tone={tone}>
      <Icon className={cn(status === "executing" && "animate-spin")} aria-hidden />
      {label ?? humanize(status)}
    </Badge>
  );
}

/** Whether an action can be undone, with the reason on hover. */
export function ReversibleBadge({ reversible }: { reversible: boolean }) {
  return (
    <Tooltip
      content={
        reversible
          ? "Can be rolled back from the audit trail."
          : "Cannot be undone. A snapshot is taken first where possible."
      }
    >
      <Badge tone={reversible ? "outline" : "danger"} tabIndex={0}>
        {reversible ? <Undo2 aria-hidden /> : <AlertTriangle aria-hidden />}
        {reversible ? "Reversible" : "Irreversible"}
      </Badge>
    </Tooltip>
  );
}

/** Resource name with its external id underneath in mono. */
export function ResourceCell({
  name,
  externalId,
  resourceType,
}: {
  name: string | null;
  externalId: string;
  resourceType?: string;
}) {
  return (
    <div className="min-w-0">
      <div className="truncate font-medium">{name ?? externalId}</div>
      <div className="truncate num text-xs text-muted-foreground">
        {resourceType ? `${humanize(resourceType)} · ` : ""}
        {externalId}
      </div>
    </div>
  );
}

/** Label/value rows for detail panels. Values are mono when they are numbers. */
export function KeyValues({
  items,
  className,
}: {
  items: [string, ReactNode][];
  className?: string;
}) {
  return (
    <dl className={cn("grid grid-cols-[minmax(8rem,auto)_1fr] gap-x-4 gap-y-2 text-sm", className)}>
      {items.map(([label, value]) => (
        <div key={label} className="contents">
          <dt className="text-muted-foreground">{label}</dt>
          <dd className={cn("min-w-0 break-words", typeof value === "number" && "num")}>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** A titled block inside a detail sheet. */
export function SheetSection({
  title,
  children,
  className,
}: {
  title: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={cn("border-b border-border py-4 first:pt-0 last:border-0", className)}>
      <h3 className="eyebrow mb-2">{title}</h3>
      {children}
    </section>
  );
}
