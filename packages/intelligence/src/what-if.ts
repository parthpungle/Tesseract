/**
 * What-if cost estimates for a hypothetical configuration change.
 * Ported from server/src/routes/what-if.ts (GCP us-central1 on-demand prices).
 */

export const VM_HOURLY_COSTS: Record<string, number> = {
  "e2-micro": 0.0076,
  "e2-small": 0.0152,
  "e2-medium": 0.0304,
  "e2-standard-2": 0.0671,
  "e2-standard-4": 0.1342,
  "e2-standard-8": 0.2684,
  "n1-standard-1": 0.0475,
  "n1-standard-2": 0.095,
  "n1-standard-4": 0.19,
  "n1-standard-8": 0.38,
  "n2-standard-2": 0.0971,
  "n2-standard-4": 0.1942,
  "n2-standard-8": 0.3885,
  "c2-standard-4": 0.2088,
  "c2-standard-8": 0.4176,
};

/** Persistent disk $/GB-month. */
export const DISK_GB_MONTH: Record<string, number> = {
  "pd-standard": 0.04,
  "pd-balanced": 0.1,
  "pd-ssd": 0.17,
};

/** Rough reserved-capacity cost of one Cloud Function max-instance slot, $/hr. */
const CF_INSTANCE_SLOT_HOURLY = 0.001;

export const WHAT_IF_CHANGE_TYPES = [
  "machine_type",
  "vm_count",
  "max_instances",
  "disk_size",
  "disk_type",
] as const;
export type WhatIfChangeType = (typeof WHAT_IF_CHANGE_TYPES)[number];

export interface WhatIfRequest {
  changeType: WhatIfChangeType;
  currentValue?: string | number;
  newValue: string | number;
  /** e.g. number of VMs with this machine type. */
  unitCount?: number;
}

export interface WhatIfResource {
  name: string | null;
  resourceType: string;
  hourlyCost: number;
  metadata: Record<string, unknown>;
}

export interface WhatIfEstimate {
  label: string;
  changeType: WhatIfChangeType;
  currentCostHourly: number;
  projectedCostHourly: number;
  currentCostMonthly: number;
  projectedCostMonthly: number;
  savingsHourly: number;
  savingsMonthly: number;
  savingsYearly: number;
  /** Change in cost, negative = cheaper. */
  percentChange: number;
  historicalAvgHourly: number;
}

const round = (n: number, d: number) => Number(n.toFixed(d));
const meta = (r: WhatIfResource | null, k: string) => r?.metadata[k];

export function estimateWhatIf(
  req: WhatIfRequest,
  resource: WhatIfResource | null,
  historicalAvgHourly?: number,
): WhatIfEstimate {
  const units = req.unitCount ?? 1;
  let current = resource?.hourlyCost ?? 0;
  let projected = 0;
  let label: string;

  switch (req.changeType) {
    case "machine_type": {
      const from = String(req.currentValue ?? meta(resource, "machineType") ?? "e2-medium");
      const to = String(req.newValue);
      const fromCost = VM_HOURLY_COSTS[from] ?? current;
      const toCost = VM_HOURLY_COSTS[to] ?? fromCost;
      current = fromCost * units;
      projected = toCost * units;
      label = `${units > 1 ? `${units}× ` : ""}${from} → ${to}`;
      break;
    }
    case "vm_count": {
      const machineType = String(req.currentValue ?? meta(resource, "machineType") ?? "e2-medium");
      const perVm = VM_HOURLY_COSTS[machineType] ?? 0.03;
      const fromCount = resource ? 1 : Number(req.currentValue ?? 1) || 1;
      const toCount = Number(req.newValue);
      current = perVm * fromCount;
      projected = perVm * toCount;
      label = `${fromCount} → ${toCount} VMs (${machineType})`;
      break;
    }
    case "max_instances": {
      const from = Number(req.currentValue ?? meta(resource, "maxInstanceCount") ?? 100);
      const to = Number(req.newValue);
      current = from * CF_INSTANCE_SLOT_HOURLY;
      projected = to * CF_INSTANCE_SLOT_HOURLY;
      label = `max instances: ${from} → ${to}`;
      break;
    }
    case "disk_size": {
      const diskType = String(req.currentValue ?? meta(resource, "diskType") ?? "pd-standard");
      const perGbHr = (DISK_GB_MONTH[diskType] ?? 0.04) / 730;
      const fromGb = Number(meta(resource, "sizeGb") ?? 10);
      const toGb = Number(req.newValue);
      current = fromGb * perGbHr;
      projected = toGb * perGbHr;
      label = `disk: ${fromGb}GB → ${toGb}GB (${diskType})`;
      break;
    }
    case "disk_type": {
      const sizeGb = Number(req.currentValue ?? meta(resource, "sizeGb") ?? 10);
      const fromType = String(meta(resource, "diskType") ?? "pd-standard");
      const toType = String(req.newValue);
      current = sizeGb * ((DISK_GB_MONTH[fromType] ?? 0.04) / 730);
      projected = sizeGb * ((DISK_GB_MONTH[toType] ?? 0.04) / 730);
      label = `${sizeGb}GB: ${fromType} → ${toType}`;
      break;
    }
  }

  const savingsHourly = current - projected;
  return {
    label,
    changeType: req.changeType,
    currentCostHourly: round(current, 6),
    projectedCostHourly: round(projected, 6),
    currentCostMonthly: round(current * 730, 2),
    projectedCostMonthly: round(projected * 730, 2),
    savingsHourly: round(savingsHourly, 6),
    savingsMonthly: round(savingsHourly * 730, 2),
    savingsYearly: round(savingsHourly * 730 * 12, 2),
    percentChange: current > 0 ? round(((projected - current) / current) * 100, 1) : 0,
    historicalAvgHourly: round(historicalAvgHourly ?? current, 6),
  };
}

export function whatIfOptions() {
  return {
    machineTypes: Object.entries(VM_HOURLY_COSTS)
      .map(([type, hourlyCost]) => ({ type, hourlyCost, monthlyCost: round(hourlyCost * 730, 2) }))
      .sort((a, b) => a.hourlyCost - b.hourlyCost),
    diskTypes: Object.entries(DISK_GB_MONTH).map(([type, costPerGbMonth]) => ({
      type,
      costPerGbMonth,
    })),
  };
}
