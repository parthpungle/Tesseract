/**
 * Approvals and the action audit trail. Pending actions say why they need a
 * human, what they save and whether they can be undone; decisions always go
 * through a confirm dialog.
 */

import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { createColumnHelper } from "@tanstack/react-table";
import {
  type Action,
  type ActionEvent,
  useApproveAction,
  useGetAction,
  useGetSavings,
  useListActions,
  useListMembers,
  useRejectAction,
  useRollbackAction,
} from "@tesseract/api-client";
import { AlertTriangle, Check, CheckCircle2, History, Undo2, X } from "lucide-react";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { Page, PageHeader } from "@/components/app/page";
import {
  ActionStatusBadge,
  KeyValues,
  ResourceCell,
  ReversibleBadge,
  SheetSection,
} from "@/components/domain";
import { Kpi } from "@/components/kpi";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { DataTable } from "@/components/ui/data-table";
import { Dialog, DialogClose, DialogContent, Sheet } from "@/components/ui/dialog";
import { EmptyState, ErrorPanel, SkeletonRows } from "@/components/ui/feedback";
import { Field, Textarea } from "@/components/ui/form";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/menu";
import { invalidatePaths } from "@/lib/api";
import { ago, count, dateTime, EMPTY, humanize, money, moneyRate } from "@/lib/format";
import { useCan } from "@/lib/session";

const col = createColumnHelper<Action>();

const resourceColumn = col.accessor((a) => a.resource.name ?? a.resource.externalId, {
  id: "resource",
  header: "Resource",
  cell: (c) => (
    <ResourceCell
      name={c.row.original.resource.name}
      externalId={c.row.original.resource.externalId}
      resourceType={c.row.original.resource.resourceType}
    />
  ),
});

const savingsColumn = col.accessor((a) => a.savingsMonthlyProjected ?? 0, {
  id: "savings",
  header: "Saves / mo",
  cell: (c) => (c.row.original.savingsMonthlyProjected ? money(c.getValue()) : EMPTY),
  meta: { numeric: true },
});

const pendingColumns = [
  col.accessor("actionType", {
    header: "Action",
    cell: (c) => (
      <div className="min-w-0 max-w-xs xl:max-w-md">
        <div className="font-medium">{humanize(c.getValue())}</div>
        <div className="truncate text-xs text-muted-foreground">
          {c.row.original.policyReason ?? "Needs approval"}
        </div>
      </div>
    ),
  }),
  resourceColumn,
  savingsColumn,
  col.accessor("reversible", {
    header: "Undo",
    cell: (c) => <ReversibleBadge reversible={c.getValue()} />,
    meta: { hideOnMobile: true },
  }),
  col.accessor("requestedAt", {
    header: "Waiting",
    cell: (c) => <span title={dateTime(c.getValue())}>{ago(c.getValue())}</span>,
    meta: { className: "whitespace-nowrap" },
  }),
];

const historyColumns = [
  col.accessor("status", {
    header: "Status",
    cell: (c) => <ActionStatusBadge status={c.getValue()} />,
    meta: { className: "w-32" },
  }),
  col.accessor("actionType", {
    header: "Action",
    cell: (c) => (
      <span className="font-medium">
        {humanize(c.getValue())}
        {c.row.original.dryRun ? (
          <Badge tone="outline" className="ml-2">
            Dry run
          </Badge>
        ) : null}
      </span>
    ),
  }),
  resourceColumn,
  savingsColumn,
  col.accessor((a) => a.executedAt ?? a.decidedAt ?? a.requestedAt, {
    id: "when",
    header: "When",
    cell: (c) => <span title={dateTime(c.getValue())}>{ago(c.getValue())}</span>,
    meta: { className: "whitespace-nowrap" },
  }),
];

export function ActionsPage() {
  const search = useSearch({ from: "/app/actions" });
  const navigate = useNavigate({ from: "/actions" });
  const tab = search.tab ?? "pending";
  const setSearch = (next: Partial<typeof search>) =>
    void navigate({ search: (prev) => ({ ...prev, ...next }), replace: true });

  const pending = useListActions({ status: "pending_approval", limit: 200 });
  const all = useListActions({ limit: 200 });
  const history = useMemo(
    () => (all.data?.data ?? []).filter((a) => a.status !== "pending_approval"),
    [all.data],
  );
  const savings = useGetSavings();
  const sum = savings.data?.summary;
  const open = (a: Action) => setSearch({ id: a.id });

  return (
    <Page>
      <PageHeader
        title="Approvals"
        description="Fixes that need a human decision, and the full record of what was done."
      />

      <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Kpi
          label="Waiting"
          loading={pending.isPending}
          tone={pending.data?.data.length ? "warning" : "neutral"}
          value={count(pending.data?.data.length)}
          hint={`${money(
            pending.data?.data.reduce((s, a) => s + (a.savingsMonthlyProjected ?? 0), 0),
          )}/mo if approved`}
        />
        <Kpi
          label="Saving"
          loading={!sum}
          tone="success"
          value={money(sum?.totalMonthly)}
          hint="per month from completed actions"
        />
        <Kpi
          label="Completed"
          loading={!sum}
          value={count(sum?.successful)}
          hint={`${count(sum?.failed)} failed`}
        />
        <Kpi
          label="Rolled back"
          loading={!sum}
          value={count(sum?.rolledBack)}
          hint={`of ${count(sum?.totalActions)} total`}
        />
      </div>

      <Tabs value={tab} onValueChange={(v) => setSearch({ tab: v as "pending" | "history" })}>
        <TabsList>
          <TabsTrigger value="pending">
            Pending
            {pending.data?.data.length ? (
              <Badge tone="warning" className="ml-1.5">
                {pending.data.data.length}
              </Badge>
            ) : null}
          </TabsTrigger>
          <TabsTrigger value="history">History</TabsTrigger>
        </TabsList>

        <TabsContent value="pending">
          <Card className="mt-3">
            {pending.error ? (
              <ErrorPanel error={pending.error} onRetry={() => void pending.refetch()} />
            ) : pending.isPending ? (
              <SkeletonRows rows={5} />
            ) : (
              <DataTable
                columns={pendingColumns}
                data={pending.data.data}
                getRowId={(a) => a.id}
                selectedId={search.id}
                onRowClick={open}
                rowLabel={(a) =>
                  `Review ${humanize(a.actionType)} on ${a.resource.name ?? a.resource.externalId}`
                }
                initialSort={[{ id: "savings", desc: true }]}
                empty={
                  <EmptyState
                    icon={CheckCircle2}
                    title="Nothing waiting for approval"
                    description="Risky or irreversible fixes land here for a decision. Safe ones run automatically."
                  />
                }
              />
            )}
          </Card>
        </TabsContent>

        <TabsContent value="history">
          <Card className="mt-3">
            {all.error ? (
              <ErrorPanel error={all.error} onRetry={() => void all.refetch()} />
            ) : all.isPending ? (
              <SkeletonRows rows={8} />
            ) : (
              <DataTable
                columns={historyColumns}
                data={history}
                getRowId={(a) => a.id}
                selectedId={search.id}
                onRowClick={open}
                rowLabel={(a) =>
                  `Open ${humanize(a.actionType)} on ${a.resource.name ?? a.resource.externalId}`
                }
                initialSort={[{ id: "when", desc: true }]}
                empty={<EmptyState icon={History} title="No actions yet" />}
              />
            )}
          </Card>
        </TabsContent>
      </Tabs>

      <ActionSheet id={search.id} onClose={() => setSearch({ id: undefined })} />
    </Page>
  );
}

// ─── Detail sheet ─────────────────────────────────────────────────────────────

function ActionSheet({ id, onClose }: { id: string | undefined; onClose: () => void }) {
  const action = useGetAction(id ?? "", { query: { enabled: Boolean(id) } });
  const a = action.data;
  return (
    <Sheet
      open={Boolean(id)}
      onOpenChange={(o) => !o && onClose()}
      title={
        a ? `${humanize(a.actionType)} · ${a.resource.name ?? a.resource.externalId}` : "Action"
      }
      description={a ? `Requested ${ago(a.requestedAt)}` : undefined}
    >
      {action.error ? (
        <ErrorPanel error={action.error} className="m-0" />
      ) : !a ? (
        <SkeletonRows rows={6} />
      ) : (
        <ActionDetail action={a} events={a.events} />
      )}
    </Sheet>
  );
}

function ActionDetail({ action: a, events }: { action: Action; events: ActionEvent[] }) {
  const canDecide = useCan("decide", "Action");
  const canRollback = useCan("rollback", "Action");
  const members = useListMembers();
  const nameOf = (userId: string | null) => {
    if (!userId) return null;
    const m = members.data?.data.find((x) => x.userId === userId);
    return m ? (m.name ?? m.email) : "A former member";
  };
  const details = Object.entries(a.details ?? {}).filter(
    ([, v]) => v !== null && typeof v !== "object",
  );

  return (
    <div>
      <div className="mb-4 flex flex-wrap gap-1.5">
        <ActionStatusBadge status={a.status} />
        <ReversibleBadge reversible={a.reversible} />
        {a.dryRun ? <Badge tone="outline">Dry run</Badge> : null}
      </div>

      {a.status === "pending_approval" ? (
        <div className="mb-4 rounded-md border border-warning/30 bg-warning-soft p-3 text-sm">
          <p className="font-medium text-warning">Why this needs approval</p>
          <p className="mt-0.5">
            {a.policyReason ?? "Policy requires a human decision for this action."}
          </p>
        </div>
      ) : null}

      {(a.canApprove && canDecide) || (a.canRollback && canRollback) ? (
        <div className="mb-4 flex flex-wrap gap-2">
          {a.canApprove && canDecide ? (
            <>
              <DecisionDialog action={a} mode="approve" />
              <DecisionDialog action={a} mode="reject" />
            </>
          ) : null}
          {a.canRollback && canRollback ? <RollbackDialog action={a} /> : null}
        </div>
      ) : a.canApprove ? (
        <p className="mb-4 text-sm text-muted-foreground">
          Approvers and admins can decide on this action.
        </p>
      ) : null}

      <SheetSection title="Cost impact">
        <dl className="grid grid-cols-3 gap-3">
          <div>
            <dt className="eyebrow">Before</dt>
            <dd className="num mt-1">{moneyRate(a.costBeforeHourly)}</dd>
          </div>
          <div>
            <dt className="eyebrow">After</dt>
            <dd className="num mt-1">{moneyRate(a.costAfterHourly)}</dd>
          </div>
          <div>
            <dt className="eyebrow">Saves</dt>
            <dd className="num mt-1 text-success">{money(a.savingsMonthlyProjected)}/mo</dd>
          </div>
        </dl>
      </SheetSection>

      <SheetSection title="Details">
        <KeyValues
          items={[
            [
              "Resource",
              <ResourceCell
                key="r"
                name={a.resource.name}
                externalId={a.resource.externalId}
                resourceType={a.resource.resourceType}
              />,
            ],
            ["Requested", dateTime(a.requestedAt)],
            [
              "Decided",
              a.decidedAt
                ? `${dateTime(a.decidedAt)}${a.decidedBy ? ` by ${nameOf(a.decidedBy)}` : ""}`
                : EMPTY,
            ],
            ["Executed", dateTime(a.executedAt)],
            ...details.map(([k, v]) => [humanize(k), String(v)] as [string, string]),
          ]}
        />
        {a.anomalyId ? (
          <Link
            to="/anomalies"
            search={{ id: a.anomalyId, status: "all" }}
            className="mt-3 inline-block text-sm text-accent hover:underline"
          >
            View the anomaly that triggered this
          </Link>
        ) : null}
      </SheetSection>

      <SheetSection title="Audit trail">
        {events.length === 0 ? (
          <p className="text-sm text-muted-foreground">No events recorded.</p>
        ) : (
          <ol className="relative grid gap-3 border-l border-border pl-4">
            {[...events]
              .sort((x, y) => Date.parse(x.at) - Date.parse(y.at))
              .map((e) => (
                <li key={e.id} className="relative">
                  <span className="absolute -left-[21px] top-1.5 size-2.5 rounded-full border-2 border-surface bg-border-strong" />
                  <div className="flex flex-wrap items-center gap-1.5 text-sm">
                    {e.fromStatus ? (
                      <>
                        <ActionStatusBadge status={e.fromStatus} />
                        <span className="text-muted-foreground" aria-hidden>
                          →
                        </span>
                        <span className="sr-only">to</span>
                      </>
                    ) : null}
                    <ActionStatusBadge status={e.toStatus} />
                  </div>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {dateTime(e.at)} · {actorLabel(e, nameOf)}
                  </p>
                  {e.note ? <p className="mt-1 text-sm">“{e.note}”</p> : null}
                </li>
              ))}
          </ol>
        )}
      </SheetSection>
    </div>
  );
}

function actorLabel(e: ActionEvent, nameOf: (id: string | null) => string | null) {
  if (e.actorType === "user") return nameOf(e.actorUserId) ?? "A user";
  if (e.actorType === "api_key") return "API key";
  return "Tesseract";
}

// ─── Decisions ────────────────────────────────────────────────────────────────

function afterDecision() {
  void invalidatePaths("/api/actions", "/api/dashboard", "/api/anomalies", "/api/analytics/kpis");
}

function DecisionDialog({ action, mode }: { action: Action; mode: "approve" | "reject" }) {
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState("");
  const options = {
    mutation: {
      onSuccess: () => {
        toast.success(
          mode === "approve" ? "Approved. Running it now." : "Rejected. Nothing will change.",
        );
        setOpen(false);
        setNote("");
        afterDecision();
      },
    },
  };
  const approve = useApproveAction(options);
  const reject = useRejectAction(options);
  const m = mode === "approve" ? approve : reject;
  const target = action.resource.name ?? action.resource.externalId;

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <Button variant={mode === "approve" ? "primary" : "outline"} onClick={() => setOpen(true)}>
        {mode === "approve" ? <Check /> : <X />}
        {mode === "approve" ? "Approve" : "Reject"}
      </Button>
      <DialogContent
        title={
          mode === "approve"
            ? `Approve ${humanize(action.actionType).toLowerCase()}?`
            : "Reject this action?"
        }
        description={
          mode === "approve"
            ? `Tesseract will run this on ${target} right away${action.savingsMonthlyProjected ? `, saving about ${money(action.savingsMonthlyProjected)}/mo` : ""}.`
            : `Nothing changes on ${target}. The anomaly stays open.`
        }
        footer={
          <>
            <DialogClose asChild>
              <Button variant="ghost">Cancel</Button>
            </DialogClose>
            <Button
              variant={
                mode === "approve" ? (action.reversible ? "primary" : "danger") : "secondary"
              }
              loading={m.isPending}
              onClick={() => m.mutate({ id: action.id, data: { note: note.trim() || undefined } })}
            >
              {mode === "approve" ? "Approve and run" : "Reject"}
            </Button>
          </>
        }
      >
        {mode === "approve" && !action.reversible ? (
          <p className="flex gap-2 rounded-md bg-danger-soft p-3 text-sm text-danger" role="alert">
            <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
            This can't be undone. A snapshot is taken first where the provider supports it.
          </p>
        ) : null}
        <Field label="Note" htmlFor={`note-${mode}`} hint="Optional. Saved to the audit trail.">
          <Textarea
            id={`note-${mode}`}
            rows={3}
            maxLength={1000}
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
        </Field>
      </DialogContent>
    </Dialog>
  );
}

function RollbackDialog({ action }: { action: Action }) {
  const [open, setOpen] = useState(false);
  const rollback = useRollbackAction({
    mutation: {
      onSuccess: () => {
        toast.success("Rollback started", { description: "The status updates when it finishes." });
        setOpen(false);
        afterDecision();
      },
    },
  });
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <Button variant="outline" onClick={() => setOpen(true)}>
        <Undo2 /> Roll back
      </Button>
      <DialogContent
        title="Roll back this action?"
        description={`Restores ${action.resource.name ?? action.resource.externalId} to how it was before, and the savings stop.`}
        footer={
          <>
            <DialogClose asChild>
              <Button variant="ghost">Cancel</Button>
            </DialogClose>
            <Button loading={rollback.isPending} onClick={() => rollback.mutate({ id: action.id })}>
              Roll back
            </Button>
          </>
        }
      />
    </Dialog>
  );
}
