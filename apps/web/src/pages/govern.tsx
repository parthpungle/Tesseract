/** Budgets (with burn-rate projection) and the compliance report. */
import { zodResolver } from "@hookform/resolvers/zod";
import { Link } from "@tanstack/react-router";
import { createColumnHelper } from "@tanstack/react-table";
import {
  type Budget,
  type ComplianceReportRiskItemsItem,
  useCreateBudget,
  useDeleteBudget,
  useGetComplianceReport,
  useListBudgets,
} from "@tesseract/api-client";
import { ResourceType } from "@tesseract/shared";
import { Plus, ShieldCheck, Trash2, Wallet } from "lucide-react";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";
import { Page, PageHeader } from "@/components/app/page";
import { ResourceCell, SeverityBadge } from "@/components/domain";
import { Kpi } from "@/components/kpi";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardHeader } from "@/components/ui/card";
import { DataTable } from "@/components/ui/data-table";
import { Dialog, DialogClose, DialogContent } from "@/components/ui/dialog";
import { EmptyState, ErrorPanel, Progress, SkeletonRows } from "@/components/ui/feedback";
import { Field, Input, Select } from "@/components/ui/form";
import { invalidatePaths } from "@/lib/api";
import { ago, count, dateTime, EMPTY, humanize, money, pct } from "@/lib/format";
import { useCan } from "@/lib/session";

// ─── Budgets ──────────────────────────────────────────────────────────────────

/** Spend so far this month extrapolated to month-end at the same daily rate. */
function projectedSpend(b: Budget, now = new Date()) {
  const day = now.getUTCDate() - 1 + now.getUTCHours() / 24;
  const days = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate();
  return day > 0.25 ? (b.currentSpend / day) * days : null;
}

export function BudgetsPage() {
  const budgets = useListBudgets();
  const canCreate = useCan("create", "Budget");
  const rows = budgets.data?.data ?? [];
  const over = rows.filter((b) => b.percentUsed >= 100).length;

  return (
    <Page>
      <PageHeader
        title="Budgets"
        description="Monthly limits with alerts at the thresholds you choose."
        actions={canCreate ? <CreateBudgetDialog /> : null}
      />
      {budgets.error ? (
        <ErrorPanel error={budgets.error} onRetry={() => void budgets.refetch()} className="mx-0" />
      ) : budgets.isPending ? (
        <Card>
          <SkeletonRows rows={4} />
        </Card>
      ) : rows.length === 0 ? (
        <Card>
          <EmptyState
            icon={Wallet}
            title="No budgets yet"
            description={
              canCreate
                ? "Set a monthly limit for the whole fleet or one resource type, and get alerted before you cross it."
                : "An admin can set monthly limits and alerts."
            }
            action={canCreate ? <CreateBudgetDialog /> : undefined}
          />
        </Card>
      ) : (
        <>
          {over > 0 ? (
            <p
              className="mb-3 rounded-md border border-danger/30 bg-danger-soft px-3 py-2 text-sm text-danger"
              role="status"
            >
              {over} {over === 1 ? "budget is" : "budgets are"} over the limit this month.
            </p>
          ) : null}
          <ul className="grid gap-3 lg:grid-cols-2">
            {rows.map((b) => (
              <BudgetCard key={b.id} budget={b} />
            ))}
          </ul>
        </>
      )}
    </Page>
  );
}

function BudgetCard({ budget: b }: { budget: Budget }) {
  const canDelete = useCan("delete", "Budget");
  const projected = projectedSpend(b);
  const willExceed = projected != null && projected > b.monthlyLimit;
  return (
    <li>
      <Card className="p-4">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h3 className="truncate font-medium">{b.name}</h3>
            <p className="text-xs text-muted-foreground">
              {b.resourceType ? humanize(b.resourceType) : "All resources"} ·{" "}
              {b.lastChecked ? `checked ${ago(b.lastChecked)}` : "not checked yet"}
            </p>
          </div>
          {canDelete ? <DeleteBudgetDialog budget={b} /> : null}
        </div>
        <div className="mt-4 flex items-baseline justify-between gap-2">
          <span className="num text-xl font-medium">{money(b.currentSpend)}</span>
          <span className="num text-sm text-muted-foreground">of {money(b.monthlyLimit)}</span>
        </div>
        <div className="mt-2">
          <Progress
            value={b.percentUsed}
            warnAt={Math.min(...b.alertThresholds, 80)}
            label={`${b.name}: ${pct(b.percentUsed)} used`}
          />
        </div>
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-xs">
          <span className="num">{pct(b.percentUsed, 1)} used</span>
          <span className={willExceed ? "text-danger" : "text-muted-foreground"}>
            {projected == null
              ? "Projection after the first day"
              : `On pace for ${money(projected)}`}
          </span>
        </div>
        <div className="mt-3 flex flex-wrap gap-1.5">
          <span className="sr-only">Alert thresholds:</span>
          {b.alertThresholds.map((t) => (
            <Badge key={t} tone={b.alertsSent.includes(t) ? "warning" : "outline"} className="num">
              {t}%{b.alertsSent.includes(t) ? " sent" : ""}
            </Badge>
          ))}
        </div>
      </Card>
    </li>
  );
}

const BudgetForm = z.object({
  name: z.string().trim().min(1, "Name the budget").max(200),
  resourceType: z.union([ResourceType, z.literal("")]),
  monthlyLimit: z.coerce.number<string>().positive("Enter an amount above zero"),
  thresholds: z
    .string()
    .trim()
    .transform((s) =>
      s
        .split(/[\s,]+/)
        .filter(Boolean)
        .map(Number),
    )
    .pipe(
      z
        .array(z.number().int("Whole percentages only").min(1).max(200, "Up to 200%"))
        .min(1, "Add at least one threshold")
        .refine((a) => new Set(a).size === a.length, "Thresholds must be different"),
    ),
});

function CreateBudgetDialog() {
  const [open, setOpen] = useState(false);
  const form = useForm<z.input<typeof BudgetForm>, unknown, z.output<typeof BudgetForm>>({
    resolver: zodResolver(BudgetForm),
    defaultValues: { name: "", resourceType: "", monthlyLimit: "", thresholds: "50, 80, 100" },
  });
  const create = useCreateBudget({
    mutation: {
      onSuccess: (b) => {
        toast.success(`Budget "${b.name}" created`);
        setOpen(false);
        form.reset();
        void invalidatePaths("/api/budgets");
      },
    },
  });
  const e = form.formState.errors;
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <Button onClick={() => setOpen(true)}>
        <Plus /> New budget
      </Button>
      <DialogContent title="New budget" description="Alerts go out once per threshold each month.">
        <form
          id="budget-form"
          className="grid gap-4"
          noValidate
          onSubmit={form.handleSubmit((v) =>
            create.mutate({
              data: {
                name: v.name,
                resourceType: v.resourceType || null,
                monthlyLimit: v.monthlyLimit,
                alertThresholds: [...v.thresholds].sort((a, b) => a - b),
              },
            }),
          )}
        >
          <Field label="Name" htmlFor="b-name" error={e.name?.message}>
            <Input
              id="b-name"
              autoFocus
              aria-invalid={Boolean(e.name)}
              {...form.register("name")}
            />
          </Field>
          <Field label="Applies to" htmlFor="b-type">
            <Select id="b-type" {...form.register("resourceType")}>
              <option value="">All resources</option>
              {ResourceType.options.map((t) => (
                <option key={t} value={t}>
                  {humanize(t)}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Monthly limit (USD)" htmlFor="b-limit" error={e.monthlyLimit?.message}>
            <Input
              id="b-limit"
              type="number"
              min={0}
              step="0.01"
              inputMode="decimal"
              aria-invalid={Boolean(e.monthlyLimit)}
              {...form.register("monthlyLimit")}
            />
          </Field>
          <Field
            label="Alert at (% of limit)"
            htmlFor="b-thresholds"
            hint="Comma-separated, e.g. 50, 80, 100"
            error={e.thresholds?.message}
          >
            <Input
              id="b-thresholds"
              aria-invalid={Boolean(e.thresholds)}
              {...form.register("thresholds")}
            />
          </Field>
          <div className="flex justify-end gap-2">
            <DialogClose asChild>
              <Button type="button" variant="ghost">
                Cancel
              </Button>
            </DialogClose>
            <Button type="submit" loading={create.isPending}>
              Create budget
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function DeleteBudgetDialog({ budget }: { budget: Budget }) {
  const [open, setOpen] = useState(false);
  const del = useDeleteBudget({
    mutation: {
      onSuccess: () => {
        toast.success(`Budget "${budget.name}" deleted`);
        setOpen(false);
        void invalidatePaths("/api/budgets");
      },
    },
  });
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label={`Delete budget ${budget.name}`}
        onClick={() => setOpen(true)}
      >
        <Trash2 />
      </Button>
      <DialogContent
        title={`Delete "${budget.name}"?`}
        description="Its alerts stop. This can't be undone."
        footer={
          <>
            <DialogClose asChild>
              <Button variant="ghost">Cancel</Button>
            </DialogClose>
            <Button
              variant="danger"
              loading={del.isPending}
              onClick={() => del.mutate({ id: budget.id })}
            >
              Delete budget
            </Button>
          </>
        }
      />
    </Dialog>
  );
}

// ─── Compliance ───────────────────────────────────────────────────────────────

const riskCol = createColumnHelper<ComplianceReportRiskItemsItem>();
const riskColumns = [
  riskCol.accessor((r) => ({ low: 0, medium: 1, high: 2, critical: 3 })[r.severity] ?? 0, {
    id: "severity",
    header: "Severity",
    cell: (c) => <SeverityBadge severity={c.row.original.severity} />,
    meta: { className: "w-28" },
  }),
  riskCol.accessor("type", {
    header: "Issue",
    cell: (c) => (
      <div className="min-w-0 max-w-xs xl:max-w-md">
        <div className="font-medium">{humanize(c.getValue())}</div>
        <div className="truncate text-xs text-muted-foreground">{c.row.original.issue}</div>
      </div>
    ),
  }),
  riskCol.accessor((r) => r.resourceName ?? r.resourceId, {
    id: "resource",
    header: "Resource",
    cell: (c) => (
      <ResourceCell
        name={c.row.original.resourceName}
        externalId={c.row.original.resourceId}
        resourceType={c.row.original.resourceType}
      />
    ),
  }),
  riskCol.accessor("monthlyCost", {
    header: "Monthly",
    cell: (c) => money(c.getValue()),
    meta: { numeric: true },
  }),
];

export function CompliancePage() {
  const report = useGetComplianceReport();
  const r = report.data;
  const score = r?.complianceScore;

  return (
    <Page>
      <PageHeader
        title="Compliance"
        description={
          r
            ? `Policy checks across the fleet. Generated ${ago(r.generatedAt)}, covering the last ${r.monitoringPeriodDays} days.`
            : "Policy checks across the fleet."
        }
      />
      {report.error ? (
        <ErrorPanel error={report.error} onRetry={() => void report.refetch()} className="mx-0" />
      ) : null}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Kpi
          label="Compliance score"
          loading={!r}
          value={pct(score)}
          tone={
            score == null ? "neutral" : score >= 90 ? "success" : score >= 70 ? "warning" : "danger"
          }
          hint={
            r
              ? `${count(r.summary.compliantResources)} of ${count(r.summary.totalResources)} resources pass`
              : undefined
          }
        />
        <Kpi
          label="Risk items"
          loading={!r}
          value={count(r?.summary.riskItems)}
          tone={r && r.summary.riskItems > 0 ? "warning" : "neutral"}
          hint={r ? `${money(r.summary.totalRiskMonthlyCost)}/mo at risk` : undefined}
        />
        <Kpi
          label="Saved, 30 days"
          loading={!r}
          tone="success"
          value={money(r?.summary.totalSaved30d)}
          hint={r ? `${count(r.summary.actionsTaken30d)} actions` : undefined}
        />
        <Kpi label="Open anomalies" loading={!r} value={count(r?.summary.openAnomalies)} />
      </div>

      <Card className="mt-4">
        <CardHeader
          title="Risk items"
          description="Resources that break a policy, costliest first."
        />
        {!r ? (
          <SkeletonRows rows={5} />
        ) : (
          <DataTable
            columns={riskColumns}
            data={r.riskItems}
            initialSort={[{ id: "monthlyCost", desc: true }]}
            empty={
              <EmptyState
                icon={ShieldCheck}
                title="No policy violations"
                description="Every resource passes."
              />
            }
          />
        )}
      </Card>

      <div className="mt-4 grid gap-4 xl:grid-cols-3">
        <Card>
          <CardHeader title="Actions by type" description="Last 30 days." />
          {!r ? (
            <SkeletonRows rows={3} />
          ) : r.actionsByType.length === 0 ? (
            <EmptyState title="No actions yet" />
          ) : (
            <ul className="divide-y divide-border">
              {r.actionsByType.map((a) => (
                <li key={a.actionType} className="flex items-center gap-3 px-4 py-2.5 text-sm">
                  <span className="flex-1">{humanize(a.actionType)}</span>
                  <span className="num text-muted-foreground">{count(a.count)}×</span>
                  <span className="num w-24 text-right text-success">
                    {money(a.totalMonthlySavings)}/mo
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Card>
        <Card className="xl:col-span-2">
          <CardHeader
            title="Executed actions"
            description="Audit log for reviewers."
            actions={
              <Link
                to="/actions"
                search={{ tab: "history" }}
                className="text-xs text-muted-foreground hover:text-foreground"
              >
                Full audit trail
              </Link>
            }
          />
          {!r ? (
            <SkeletonRows rows={5} />
          ) : r.actionsAudit.length === 0 ? (
            <EmptyState title="Nothing executed in this period" />
          ) : (
            <div className="max-h-96 overflow-y-auto">
              <table className="w-full text-sm">
                <thead className="sticky top-0 bg-surface">
                  <tr className="border-b border-border">
                    {["When", "Action", "Resource", "Status", "Saves / mo"].map((h, i) => (
                      <th
                        key={h}
                        scope="col"
                        className={`eyebrow px-4 py-2 font-normal ${i === 4 ? "text-right" : "text-left"}`}
                      >
                        {h}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {r.actionsAudit.map((a) => (
                    <tr
                      key={`${a.executedAt}-${a.resourceId}-${a.actionType}`}
                      className="border-b border-border last:border-0"
                    >
                      <td className="whitespace-nowrap px-4 py-[var(--row-y)] text-xs text-muted-foreground">
                        {dateTime(a.executedAt)}
                      </td>
                      <td className="px-4 py-[var(--row-y)]">
                        {humanize(a.actionType)}
                        {a.dryRun ? (
                          <Badge tone="outline" className="ml-2">
                            Dry run
                          </Badge>
                        ) : null}
                      </td>
                      <td className="num px-4 py-[var(--row-y)] text-xs">{a.resourceId}</td>
                      <td className="px-4 py-[var(--row-y)]">{humanize(a.status)}</td>
                      <td className="num px-4 py-[var(--row-y)] text-right">
                        {a.savingsMonthly == null ? EMPTY : money(a.savingsMonthly)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      </div>
    </Page>
  );
}
