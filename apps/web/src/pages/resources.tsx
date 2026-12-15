/** Inventory: every resource with its cost, efficiency and classification. */

import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { createColumnHelper } from "@tanstack/react-table";
import { type Resource, useGetResource, useListResources } from "@tesseract/api-client";
import { ResourceType } from "@tesseract/shared";
import { Calculator, Server } from "lucide-react";
import { Page, PageHeader } from "@/components/app/page";
import { KeyValues, ResourceCell, SheetSection } from "@/components/domain";
import { Badge, type BadgeTone } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { DataTable } from "@/components/ui/data-table";
import { Sheet } from "@/components/ui/dialog";
import { EmptyState, ErrorPanel, Progress, SkeletonRows } from "@/components/ui/feedback";
import { Label, Select } from "@/components/ui/form";
import { count, dateTime, EMPTY, humanize, money, moneyRate, pct, percent } from "@/lib/format";

const CLASSIFICATION: Record<string, BadgeTone> = {
  CRITICAL_WASTE: "danger",
  NECESSARY_EXPENSE: "info",
  EFFICIENT: "success",
  IGNORABLE: "neutral",
};

export function ClassificationBadge({ value }: { value: string | null }) {
  if (!value) return <span className="text-muted-foreground">{EMPTY}</span>;
  return <Badge tone={CLASSIFICATION[value] ?? "neutral"}>{humanize(value)}</Badge>;
}

const col = createColumnHelper<Resource>();
const columns = [
  col.accessor((r) => r.name ?? r.externalId, {
    id: "name",
    header: "Resource",
    cell: (c) => (
      <ResourceCell
        name={c.row.original.name}
        externalId={c.row.original.externalId}
        resourceType={c.row.original.resourceType}
      />
    ),
  }),
  col.accessor("status", {
    header: "Status",
    cell: (c) => (c.getValue() ? <Badge tone="outline">{humanize(c.getValue())}</Badge> : EMPTY),
  }),
  col.accessor("region", {
    header: "Region",
    cell: (c) => c.getValue() ?? EMPTY,
    meta: { hideOnMobile: true, className: "whitespace-nowrap" },
  }),
  col.accessor("instanceType", {
    header: "Size",
    cell: (c) => <span className="num text-xs">{c.getValue() ?? EMPTY}</span>,
    meta: { hideOnMobile: true, className: "whitespace-nowrap" },
  }),
  col.accessor("classification", {
    header: "Class",
    cell: (c) => <ClassificationBadge value={c.getValue()} />,
  }),
  col.accessor((r) => r.efficiencyScore ?? -1, {
    id: "efficiency",
    header: "Efficiency",
    cell: (c) => percent(c.row.original.efficiencyScore),
    meta: { numeric: true, hideOnMobile: true },
  }),
  col.accessor("monthlyCost", {
    header: "Monthly",
    cell: (c) => money(c.getValue()),
    meta: { numeric: true },
  }),
];

export function ResourcesPage() {
  const search = useSearch({ from: "/app/resources" });
  const navigate = useNavigate({ from: "/resources" });
  const setSearch = (next: Partial<typeof search>) =>
    void navigate({ search: (prev) => ({ ...prev, ...next }), replace: true });
  const list = useListResources({ limit: 200, resourceType: search.type });
  const rows = list.data?.data ?? [];

  return (
    <Page>
      <PageHeader
        title="Resources"
        description="Everything Tesseract watches, with what it costs and how well it's used."
      />
      <Card>
        <div className="flex flex-wrap items-center gap-3 border-b border-border px-4 py-3">
          <div className="flex items-center gap-2">
            <Label htmlFor="type" className="text-xs text-muted-foreground">
              Type
            </Label>
            <Select
              id="type"
              className="h-7 w-40 text-xs"
              value={search.type ?? ""}
              onChange={(e) =>
                setSearch({ type: e.target.value ? ResourceType.parse(e.target.value) : undefined })
              }
            >
              <option value="">All types</option>
              {ResourceType.options.map((t) => (
                <option key={t} value={t}>
                  {humanize(t)}
                </option>
              ))}
            </Select>
          </div>
          <span className="num ml-auto text-xs text-muted-foreground">
            {list.data ? `${count(rows.length)} of ${count(list.data.total)}` : ""}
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
            getRowId={(r) => r.id}
            selectedId={search.id}
            onRowClick={(r) => setSearch({ id: r.id })}
            rowLabel={(r) => `Open ${r.name ?? r.externalId}`}
            initialSort={[{ id: "monthlyCost", desc: true }]}
            empty={
              <EmptyState
                icon={Server}
                title="No resources yet"
                description="Resources appear after the first inventory scan of a connected cloud account."
              />
            }
          />
        )}
      </Card>
      <ResourceSheet id={search.id} onClose={() => setSearch({ id: undefined })} />
    </Page>
  );
}

function ResourceSheet({ id, onClose }: { id: string | undefined; onClose: () => void }) {
  const resource = useGetResource(id ?? "", { query: { enabled: Boolean(id) } });
  const r = resource.data;
  const tags = Object.entries(r?.tags ?? {});
  const meta = Object.entries(r?.metadata ?? {}).filter(
    ([, v]) => v !== null && typeof v !== "object",
  );
  return (
    <Sheet
      open={Boolean(id)}
      onOpenChange={(o) => !o && onClose()}
      title={r ? (r.name ?? r.externalId) : "Resource"}
      description={r ? `${humanize(r.resourceType)} · ${r.externalId}` : undefined}
    >
      {resource.error ? (
        <ErrorPanel error={resource.error} className="m-0" />
      ) : !r ? (
        <SkeletonRows rows={6} />
      ) : (
        <div>
          <div className="mb-4 flex flex-wrap items-center gap-2">
            <ClassificationBadge value={r.classification} />
            {r.status ? <Badge tone="outline">{humanize(r.status)}</Badge> : null}
            <Button asChild variant="outline" size="sm" className="ml-auto">
              <Link to="/what-if" search={{ resourceId: r.id }}>
                <Calculator /> Model a change
              </Link>
            </Button>
          </div>
          <SheetSection title="Cost">
            <dl className="grid grid-cols-3 gap-3">
              <div>
                <dt className="eyebrow">Monthly</dt>
                <dd className="num mt-1 text-lg">{money(r.monthlyCost)}</dd>
              </div>
              <div>
                <dt className="eyebrow">Rate</dt>
                <dd className="num mt-1 text-lg">{moneyRate(r.hourlyCost)}</dd>
              </div>
              <div>
                <dt className="eyebrow">Share of fleet</dt>
                <dd className="num mt-1 text-lg">{pct(r.costContribution, 1)}</dd>
              </div>
            </dl>
            {r.efficiencyScore != null ? (
              <div className="mt-4">
                <div className="mb-1 flex justify-between text-xs">
                  <span className="text-muted-foreground">Efficiency</span>
                  <span className="num">{percent(r.efficiencyScore)}</span>
                </div>
                {/* Low efficiency is the problem, so invert the thresholds. */}
                <Progress
                  value={(1 - r.efficiencyScore) * 100}
                  warnAt={50}
                  dangerAt={75}
                  label="Wasted capacity"
                />
              </div>
            ) : null}
          </SheetSection>
          <SheetSection title="Details">
            <KeyValues
              items={[
                ["Region", r.region ?? EMPTY],
                ["Size", r.instanceType ?? EMPTY],
                ["Workload", humanize(r.workloadProfile)],
                ["First seen", dateTime(r.firstSeen)],
                ["Last seen", dateTime(r.lastSeen)],
                ...meta.map(([k, v]) => [humanize(k), String(v)] as [string, string]),
              ]}
            />
          </SheetSection>
          <SheetSection title="Labels">
            {tags.length ? (
              <div className="flex flex-wrap gap-1.5">
                {tags.map(([k, v]) => (
                  <Badge key={k} tone="outline" className="num">
                    {k}={v}
                  </Badge>
                ))}
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">
                No labels. Unlabelled resources count against compliance.
              </p>
            )}
          </SheetSection>
        </div>
      )}
    </Sheet>
  );
}
