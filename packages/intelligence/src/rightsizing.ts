/**
 * Simple rule-based recommendations (legacy GET /api/recommendations):
 * right-size or stop under-used VMs, delete unattached disks.
 */
import { getDowngradeTarget } from "./pricing";

export interface RightsizingVm {
  externalId: string;
  name: string | null;
  hourlyCost: number;
  machineType: string;
  avgCpu: number;
  maxCpu: number;
  sampleCount: number;
}

export interface RightsizingDisk {
  externalId: string;
  name: string | null;
  hourlyCost: number;
  sizeGb?: number;
  diskType?: string;
}

export interface BasicRecommendation {
  id: string;
  type: "rightsize" | "stop_idle" | "delete_unused";
  resourceId: string;
  resourceName: string | null;
  resourceType: "compute" | "disk";
  currentConfig: string;
  recommendedConfig: string;
  reason: string;
  estimatedMonthlySavings: number;
  confidence: "high" | "medium" | "low";
}

const money = (n: number) => Number(n.toFixed(2));

export function basicRecommendations(
  vms: RightsizingVm[],
  unattachedDisks: RightsizingDisk[],
): BasicRecommendation[] {
  const out: BasicRecommendation[] = [];

  for (const vm of vms) {
    if (vm.sampleCount === 0) continue;
    const downgrade = getDowngradeTarget(vm.machineType);
    if (vm.avgCpu < 15 && vm.maxCpu < 50 && downgrade) {
      out.push({
        id: `rightsize-${vm.externalId}`,
        type: "rightsize",
        resourceId: vm.externalId,
        resourceName: vm.name,
        resourceType: "compute",
        currentConfig: vm.machineType,
        recommendedConfig: downgrade.target,
        reason: `Average CPU ${vm.avgCpu.toFixed(1)}% over ${vm.sampleCount} samples (max ${vm.maxCpu.toFixed(1)}%)`,
        estimatedMonthlySavings: money(vm.hourlyCost * 730 * (downgrade.savingsPct / 100)),
        confidence: vm.avgCpu < 5 ? "high" : vm.avgCpu < 10 ? "medium" : "low",
      });
    } else if (vm.avgCpu < 5 && vm.sampleCount > 10) {
      out.push({
        id: `stop-${vm.externalId}`,
        type: "stop_idle",
        resourceId: vm.externalId,
        resourceName: vm.name,
        resourceType: "compute",
        currentConfig: vm.machineType,
        recommendedConfig: "STOPPED",
        reason: `Near-zero CPU (${vm.avgCpu.toFixed(1)}%) over ${vm.sampleCount} samples — likely unused`,
        estimatedMonthlySavings: money(vm.hourlyCost * 730),
        confidence: "high",
      });
    }
  }

  for (const disk of unattachedDisks) {
    const monthly = disk.hourlyCost * 730;
    if (monthly <= 0) continue;
    out.push({
      id: `cleanup-${disk.externalId}`,
      type: "delete_unused",
      resourceId: disk.externalId,
      resourceName: disk.name,
      resourceType: "disk",
      currentConfig: `${disk.sizeGb ?? "?"}GB ${disk.diskType ?? "pd-standard"}`,
      recommendedConfig: "DELETE",
      reason: "Disk is not attached to any instance",
      estimatedMonthlySavings: money(monthly),
      confidence: "high",
    });
  }

  return out.sort((a, b) => b.estimatedMonthlySavings - a.estimatedMonthlySavings);
}
