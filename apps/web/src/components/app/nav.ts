import type { PermissionAction, PermissionSubject } from "@tesseract/shared";
import {
  BadgeCheck,
  Boxes,
  Calculator,
  FlaskConical,
  Gauge,
  Lightbulb,
  type LucideIcon,
  PiggyBank,
  Settings,
  ShieldCheck,
  Siren,
  TrendingUp,
} from "lucide-react";

export type NavPath =
  | "/"
  | "/costs"
  | "/resources"
  | "/anomalies"
  | "/actions"
  | "/recommendations"
  | "/what-if"
  | "/budgets"
  | "/compliance"
  | "/simulator"
  | "/settings";

export interface NavItem {
  to: NavPath;
  label: string;
  icon: LucideIcon;
  /** Extra words the command palette matches on. */
  keywords?: string;
  /** Hidden unless the role allows it. */
  requires?: [PermissionAction, PermissionSubject];
  /** Shows the pending-approvals count. */
  badge?: "pendingApprovals";
}

export const NAV: { group: string; items: NavItem[] }[] = [
  {
    group: "Overview",
    items: [
      { to: "/", label: "Dashboard", icon: Gauge, keywords: "home summary kpi" },
      { to: "/costs", label: "Cost analytics", icon: TrendingUp, keywords: "spend forecast trend" },
      { to: "/resources", label: "Resources", icon: Boxes, keywords: "inventory vm disk" },
    ],
  },
  {
    group: "Detect & act",
    items: [
      { to: "/anomalies", label: "Anomalies", icon: Siren, keywords: "alerts incidents" },
      {
        to: "/actions",
        label: "Approvals",
        icon: BadgeCheck,
        keywords: "actions remediation rollback audit",
        badge: "pendingApprovals",
      },
    ],
  },
  {
    group: "Optimise",
    items: [
      {
        to: "/recommendations",
        label: "Recommendations",
        icon: Lightbulb,
        keywords: "rightsizing savings",
      },
      { to: "/what-if", label: "What-if", icon: Calculator, keywords: "simulate estimate" },
    ],
  },
  {
    group: "Govern",
    items: [
      { to: "/budgets", label: "Budgets", icon: PiggyBank, keywords: "limits alerts" },
      { to: "/compliance", label: "Compliance", icon: ShieldCheck, keywords: "audit risk labels" },
    ],
  },
  {
    group: "Workspace",
    items: [
      {
        to: "/simulator",
        label: "Simulator",
        icon: FlaskConical,
        keywords: "demo inject scenario",
        requires: ["trigger", "Simulation"],
      },
      {
        to: "/settings",
        label: "Settings",
        icon: Settings,
        keywords: "team members invites api keys",
      },
    ],
  },
];
