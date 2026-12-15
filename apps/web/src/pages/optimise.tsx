/** Recommendations (ranked by savings) and the what-if cost simulator. */
import { zodResolver } from "@hookform/resolvers/zod";
import { Link, useSearch } from "@tanstack/react-router";
import {
  type Recommendation,
  useEstimateWhatIf,
  useGetClassification,
  useGetWhatIfOptions,
  useListRecommendations,
  useListResources,
  type WhatIfResult,
} from "@tesseract/api-client";
import { ArrowRight, Calculator, Lightbulb } from "lucide-react";
import { useEffect } from "react";
import { useForm, useWatch } from "react-hook-form";
import { z } from "zod";
import { Page, PageHeader } from "@/components/app/page";
import { BarsChart, DonutChart } from "@/components/charts";
import { Kpi } from "@/components/kpi";
import { Badge, type BadgeTone } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { EmptyState, ErrorPanel, Skeleton, SkeletonRows } from "@/components/ui/feedback";
import { Field, Input, Select } from "@/components/ui/form";
import { count, humanize, money, moneyRate, pct } from "@/lib/format";
import { ClassificationBadge } from "./resources";

// ─── Recommendations ──────────────────────────────────────────────────────────

const CONFIDENCE: Record<string, BadgeTone> = {
  high: "success",
  medium: "warning",
  low: "neutral",
};

export function RecommendationsPage() {
  const recs = useListRecommendations();
  const classes = useGetClassification();
  const rows = [...(recs.data?.data ?? [])].sort(
    (a, b) => b.estimatedMonthlySavings - a.estimatedMonthlySavings,
  );
  const c = classes.data?.summary;

  return (
    <Page>
      <PageHeader
        title="Recommendations"
        description="Changes worth making, ranked by what they save. Model any of them in What-if first."
      />

      <div className="grid gap-4 xl:grid-cols-3">
        <div className="grid grid-cols-2 gap-3 xl:col-span-1 xl:grid-cols-1">
          <Kpi
            label="Potential savings"
            tone="success"
            loading={recs.isPending}
            value={`${money(recs.data?.totalPotentialSavings)}/mo`}
            hint={`${count(recs.data?.count)} recommendations`}
          />
          <Kpi
            label="Wasted spend"
            tone={c && c.totalWastedMonthly > 0 ? "danger" : "neutral"}
            loading={classes.isPending}
            value={`${money(c?.totalWastedMonthly)}/mo`}
            hint={`${count(c?.CRITICAL_WASTE)} resources classed as critical waste`}
          />
        </div>
        <Card className="xl:col-span-2">
          <CardHeader
            title="Fleet by cost class"
            description="Cost share against how well each resource is used."
          />
          <CardContent>
            {classes.error ? (
              <ErrorPanel error={classes.error} className="m-0" />
            ) : !c ? (
              <Skeleton className="h-40" />
            ) : (
              <DonutChart
                data={[
                  { label: "Critical waste", value: c.CRITICAL_WASTE },
                  { label: "Necessary expense", value: c.NECESSARY_EXPENSE },
                  { label: "Efficient", value: c.EFFICIENT },
                  { label: "Ignorable", value: c.IGNORABLE },
                ]}
                format={(v) => `${count(v)} resources`}
                ariaLabel="Resources by cost classification"
                center={
                  <div>
                    <div className="num text-sm font-medium">{count(c.total)}</div>
                    <div className="eyebrow">resources</div>
                  </div>
                }
              />
            )}
          </CardContent>
        </Card>
      </div>

      <h2 className="mb-2 mt-6 text-sm font-semibold">Ranked by savings</h2>
      {recs.error ? (
        <ErrorPanel error={recs.error} onRetry={() => void recs.refetch()} className="mx-0" />
      ) : recs.isPending ? (
        <Card>
          <SkeletonRows rows={6} />
        </Card>
      ) : rows.length === 0 ? (
        <Card>
          <EmptyState
            icon={Lightbulb}
            title="No recommendations right now"
            description="The fleet looks right-sized. New ones appear as usage changes."
          />
        </Card>
      ) : (
        <ul className="grid gap-3 lg:grid-cols-2">
          {rows.map((r) => (
            <RecommendationCard key={r.id} rec={r} />
          ))}
        </ul>
      )}
    </Page>
  );
}

function RecommendationCard({ rec: r }: { rec: Recommendation }) {
  return (
    <li>
      <Card className="flex h-full flex-col gap-3 p-4">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge tone="accent">{humanize(r.type)}</Badge>
              <Badge tone={CONFIDENCE[r.confidence] ?? "neutral"}>
                {humanize(r.confidence)} confidence
              </Badge>
              <ClassificationBadge value={r.classification} />
            </div>
            <p className="mt-2 truncate font-medium">{r.resourceName}</p>
            <p className="text-xs text-muted-foreground">
              {humanize(r.resourceType)} · {humanize(r.workloadProfile)}
            </p>
          </div>
          <div className="text-right">
            <div className="num text-lg font-medium text-success">
              {money(r.estimatedMonthlySavings)}
            </div>
            <div className="eyebrow">per month</div>
          </div>
        </div>
        <div className="flex items-center gap-2 rounded-md bg-surface-muted px-3 py-2 text-sm">
          <span className="num truncate">{r.currentConfig}</span>
          <ArrowRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          <span className="num truncate font-medium">{r.recommendedConfig}</span>
        </div>
        <p className="flex-1 text-sm text-muted-foreground">{r.reason}</p>
        <div>
          <Button asChild variant="outline" size="sm">
            <Link to="/what-if" search={{ resourceId: r.resourceId }}>
              <Calculator /> Model in What-if
            </Link>
          </Button>
        </div>
      </Card>
    </li>
  );
}

// ─── What-if ──────────────────────────────────────────────────────────────────

const CHANGE_TYPES = {
  machine_type: { label: "Change machine type", value: "Machine type", kind: "machine" },
  vm_count: { label: "Change VM count", value: "Number of VMs", kind: "number" },
  max_instances: { label: "Cap function instances", value: "Max instances", kind: "number" },
  disk_size: { label: "Resize disk", value: "Size (GB)", kind: "number" },
  disk_type: { label: "Change disk type", value: "Disk type", kind: "disk" },
} as const;
type ChangeType = keyof typeof CHANGE_TYPES;

/** Which change types make sense for a resource type. */
const FOR_TYPE: Record<string, ChangeType[]> = {
  compute: ["machine_type", "vm_count"],
  cloud_function: ["max_instances"],
  disk: ["disk_size", "disk_type"],
};

const WhatIfForm = z.object({
  resourceId: z.string(),
  changeType: z.enum(Object.keys(CHANGE_TYPES) as [ChangeType, ...ChangeType[]]),
  newValue: z.string().trim().min(1, "Choose a new value"),
  unitCount: z.coerce.number<string>().int().min(1, "At least 1").max(1000),
});
type WhatIfValues = z.input<typeof WhatIfForm>;

export function WhatIfPage() {
  const { resourceId } = useSearch({ from: "/app/what-if" });
  const resources = useListResources({ limit: 200 });
  const options = useGetWhatIfOptions();
  const estimate = useEstimateWhatIf();

  const form = useForm<WhatIfValues, unknown, z.output<typeof WhatIfForm>>({
    resolver: zodResolver(WhatIfForm),
    defaultValues: {
      resourceId: resourceId ?? "",
      changeType: "machine_type",
      newValue: "",
      unitCount: "1",
    },
  });
  const [selectedId, changeType] = useWatch({
    control: form.control,
    name: ["resourceId", "changeType"],
  });
  const resource = resources.data?.data.find((r) => r.id === selectedId);
  const allowed: ChangeType[] = resource
    ? (FOR_TYPE[resource.resourceType] ?? [])
    : (Object.keys(CHANGE_TYPES) as ChangeType[]);

  // A native select ignores a value it has no option for yet: apply the linked resource once loaded.
  useEffect(() => {
    if (resources.data && resourceId) form.setValue("resourceId", resourceId);
  }, [resources.data, resourceId, form]);

  // Keep the change type valid for the chosen resource.
  useEffect(() => {
    if (allowed.length && !allowed.includes(changeType)) {
      form.setValue("changeType", allowed[0]!);
      form.setValue("newValue", "");
    }
  }, [allowed, changeType, form]);

  const kind = CHANGE_TYPES[changeType].kind;
  const submit = form.handleSubmit((v) => {
    estimate.mutate({
      data: {
        resourceId: v.resourceId || undefined,
        changeType: v.changeType,
        newValue: kind === "number" ? Number(v.newValue) : v.newValue,
        unitCount: v.unitCount,
      },
    });
  });
  const errors = form.formState.errors;

  return (
    <Page>
      <PageHeader
        title="What-if"
        description="Price a configuration change before making it. Nothing in your cloud is touched."
      />
      <div className="grid gap-4 lg:grid-cols-[minmax(0,22rem)_1fr]">
        <Card>
          <CardHeader title="Change" />
          <CardContent>
            <form onSubmit={submit} className="grid gap-4" noValidate>
              <Field
                label="Resource"
                htmlFor="wi-resource"
                hint="Optional. Without one, list prices are used."
              >
                <Select
                  id="wi-resource"
                  {...form.register("resourceId")}
                  disabled={resources.isPending}
                >
                  <option value="">No specific resource</option>
                  {resources.data?.data
                    .filter((r) => FOR_TYPE[r.resourceType])
                    .map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.name ?? r.externalId} ({humanize(r.resourceType)})
                      </option>
                    ))}
                </Select>
              </Field>
              {resource && allowed.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  No modelled changes for this resource type yet.
                </p>
              ) : null}
              <Field label="Change" htmlFor="wi-change">
                <Select
                  id="wi-change"
                  {...form.register("changeType", {
                    onChange: () => form.setValue("newValue", ""),
                  })}
                >
                  {allowed.map((t) => (
                    <option key={t} value={t}>
                      {CHANGE_TYPES[t].label}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field
                label={CHANGE_TYPES[changeType].value}
                htmlFor="wi-value"
                error={errors.newValue?.message}
              >
                {kind === "machine" ? (
                  <Select
                    id="wi-value"
                    aria-invalid={Boolean(errors.newValue)}
                    {...form.register("newValue")}
                  >
                    <option value="">Choose…</option>
                    {options.data?.machineTypes.map((m) => (
                      <option key={m.type} value={m.type}>
                        {m.type} · {moneyRate(m.hourlyCost)}
                      </option>
                    ))}
                  </Select>
                ) : kind === "disk" ? (
                  <Select
                    id="wi-value"
                    aria-invalid={Boolean(errors.newValue)}
                    {...form.register("newValue")}
                  >
                    <option value="">Choose…</option>
                    {options.data?.diskTypes.map((d) => (
                      <option key={d.type} value={d.type}>
                        {d.type} · ${d.costPerGbMonth}/GB-mo
                      </option>
                    ))}
                  </Select>
                ) : (
                  <Input
                    id="wi-value"
                    type="number"
                    inputMode="numeric"
                    min={0}
                    aria-invalid={Boolean(errors.newValue)}
                    {...form.register("newValue")}
                  />
                )}
              </Field>
              {changeType === "machine_type" ? (
                <Field label="How many VMs" htmlFor="wi-units" error={errors.unitCount?.message}>
                  <Input
                    id="wi-units"
                    type="number"
                    min={1}
                    inputMode="numeric"
                    {...form.register("unitCount")}
                  />
                </Field>
              ) : null}
              <Button
                type="submit"
                loading={estimate.isPending}
                disabled={Boolean(resource) && allowed.length === 0}
              >
                <Calculator /> Estimate
              </Button>
            </form>
          </CardContent>
        </Card>

        <Card>
          <CardHeader title="Estimate" />
          {estimate.error ? (
            <ErrorPanel error={estimate.error} />
          ) : estimate.data ? (
            <WhatIfOutcome result={estimate.data} />
          ) : (
            <EmptyState
              icon={Calculator}
              title="Pick a change to price it"
              description="You'll see the monthly and yearly difference, compared with the last 7 days of actual cost."
            />
          )}
        </Card>
      </div>
    </Page>
  );
}

function WhatIfOutcome({ result: r }: { result: WhatIfResult }) {
  const cheaper = r.savingsMonthly >= 0;
  return (
    <CardContent className="grid gap-5">
      <div>
        <p className="num text-sm text-muted-foreground">{r.label}</p>
        {r.resource ? <p className="text-sm">{r.resource.name ?? r.resource.externalId}</p> : null}
      </div>
      <dl className="grid grid-cols-2 gap-4 md:grid-cols-4">
        <div>
          <dt className="eyebrow">Now</dt>
          <dd className="num mt-1 text-lg">{money(r.currentCostMonthly)}/mo</dd>
        </div>
        <div>
          <dt className="eyebrow">After</dt>
          <dd className="num mt-1 text-lg">{money(r.projectedCostMonthly)}/mo</dd>
        </div>
        <div>
          <dt className="eyebrow">{cheaper ? "Saves" : "Costs more"}</dt>
          <dd className={`num mt-1 text-lg ${cheaper ? "text-success" : "text-danger"}`}>
            {money(Math.abs(r.savingsMonthly))}/mo
          </dd>
        </div>
        <div>
          <dt className="eyebrow">Per year</dt>
          <dd className={`num mt-1 text-lg ${cheaper ? "text-success" : "text-danger"}`}>
            {money(Math.abs(r.savingsYearly))}
          </dd>
        </div>
      </dl>
      <BarsChart
        data={[
          { k: "Last 7 days (avg)", cost: r.historicalAvgHourly * 730 },
          { k: "Now", cost: r.currentCostMonthly },
          { k: "After change", cost: r.projectedCostMonthly },
        ]}
        xKey="k"
        series={[{ key: "cost", label: "Monthly cost" }]}
        format={(v) => money(v)}
        xFormat={(v) => v}
        height={200}
        ariaLabel="Monthly cost now, after the change, and the recent average"
      />
      <p className="text-sm text-muted-foreground">
        {pct(Math.abs(r.percentChange), 1)} {r.percentChange <= 0 ? "cheaper" : "more expensive"}.
        Based on on-demand list prices; committed-use discounts aren't included.
      </p>
    </CardContent>
  );
}
