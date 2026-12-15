/** Headline numbers: label, value, one line of context, optional sparkline. */
import { useTriggerScan } from "@tesseract/api-client";
import { Radar } from "lucide-react";
import type { ReactNode } from "react";
import { toast } from "sonner";
import { invalidatePaths } from "@/lib/api";
import { useCan } from "@/lib/session";
import { cn } from "@/lib/utils";
import { Button } from "./ui/button";
import { Card } from "./ui/card";
import { Skeleton } from "./ui/feedback";

export type KpiTone = "neutral" | "danger" | "warning" | "success";

const TONE: Record<KpiTone, string> = {
  neutral: "",
  danger: "text-danger",
  warning: "text-warning",
  success: "text-success",
};

export function Kpi({
  label,
  value,
  hint,
  tone = "neutral",
  aside,
  loading,
  className,
}: {
  label: string;
  value: ReactNode;
  hint?: ReactNode;
  tone?: KpiTone;
  /** Sparkline or a link, top right. */
  aside?: ReactNode;
  loading?: boolean;
  className?: string;
}) {
  return (
    <Card className={cn("flex flex-col gap-1.5 p-4", className)}>
      <div className="flex items-start justify-between gap-2">
        <h3 className="eyebrow">{label}</h3>
        {aside}
      </div>
      {loading ? (
        <>
          <Skeleton className="h-7 w-24" />
          <Skeleton className="h-4 w-32" />
        </>
      ) : (
        <>
          <p className={cn("num text-2xl font-medium leading-tight", TONE[tone])}>{value}</p>
          {hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
        </>
      )}
    </Card>
  );
}

/** A small label/value pair for KPI strips. */
export function Stat({
  label,
  value,
  hint,
}: {
  label: string;
  value: ReactNode;
  hint?: ReactNode;
}) {
  return (
    <div className="min-w-0">
      <dt className="eyebrow">{label}</dt>
      <dd className="num mt-1 text-lg font-medium">{value}</dd>
      {hint ? <dd className="text-xs text-muted-foreground">{hint}</dd> : null}
    </div>
  );
}

/** "Scan now" for roles that may trigger a pipeline run; hidden otherwise. */
export function ScanButton({ size = "md" }: { size?: "sm" | "md" }) {
  const allowed = useCan("trigger", "Scan");
  const scan = useTriggerScan({
    mutation: {
      onSuccess: () => {
        toast.success("Scan queued", {
          description: "Results appear here as each stage finishes.",
        });
        void invalidatePaths("/api/dashboard");
      },
    },
  });
  if (!allowed) return null;
  return (
    <Button variant="outline" size={size} onClick={() => scan.mutate()} loading={scan.isPending}>
      <Radar /> Scan now
    </Button>
  );
}
