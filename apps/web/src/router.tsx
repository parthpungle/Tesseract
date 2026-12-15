/**
 * Routes. Code-based TanStack Router: fully typed paths and search params
 * (filters, tabs, the open detail panel live in the URL, so views can be
 * shared and survive reloads). Pages are code-split.
 */

import type { QueryClient } from "@tanstack/react-query";
import {
  createRootRouteWithContext,
  createRoute,
  createRouter,
  Link,
  lazyRouteComponent,
  Outlet,
  redirect,
  useRouter,
} from "@tanstack/react-router";
import { ResourceType, Severity } from "@tesseract/shared";
import { useEffect } from "react";
import { z } from "zod";
import { AppShell } from "./components/app/app-shell";
import { Button } from "./components/ui/button";
import { EmptyState } from "./components/ui/feedback";
import { useAuth } from "./lib/auth";

interface RouterContext {
  queryClient: QueryClient;
}

function RootLayout() {
  const router = useRouter();
  const status = useAuth((s) => s.status);
  // Re-run route guards when the session ends (401, expiry, sign-out).
  // biome-ignore lint/correctness/useExhaustiveDependencies: status is the trigger, not an input.
  useEffect(() => {
    void router.invalidate();
  }, [status, router]);
  return <Outlet />;
}

function NotFound() {
  return (
    <EmptyState
      className="min-h-[60vh] justify-center"
      title="Page not found"
      description="The link may be old, or the page has moved."
      action={
        <Button asChild variant="outline">
          <Link to="/">Back to the dashboard</Link>
        </Button>
      }
    />
  );
}

const rootRoute = createRootRouteWithContext<RouterContext>()({
  component: RootLayout,
  notFoundComponent: NotFound,
});

const requireAuth = ({ location }: { location: { href: string } }) => {
  if (useAuth.getState().status !== "signed-in") {
    throw redirect({ to: "/sign-in", search: { redirect: location.href } });
  }
};

// Search params are zod schemas (Standard Schema); `.catch()` makes bad values
// fall back instead of erroring.

// ─── Public ───────────────────────────────────────────────────────────────────

const signInRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/sign-in",
  validateSearch: z.object({ redirect: z.string().optional().catch(undefined) }),
  beforeLoad: ({ search }) => {
    if (useAuth.getState().status === "signed-in") {
      throw redirect({ href: safeRedirect(search.redirect) });
    }
  },
  component: lazyRouteComponent(() => import("./pages/auth"), "SignInPage"),
});

const callbackRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/auth/callback",
  component: lazyRouteComponent(() => import("./pages/auth"), "OidcCallbackPage"),
});

const inviteRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/invite",
  component: lazyRouteComponent(() => import("./pages/auth"), "InvitePage"),
});

const onboardingRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/onboarding",
  beforeLoad: requireAuth,
  component: lazyRouteComponent(() => import("./pages/auth"), "OnboardingPage"),
});

// ─── Signed in ────────────────────────────────────────────────────────────────

const appRoute = createRoute({
  getParentRoute: () => rootRoute,
  id: "app",
  beforeLoad: requireAuth,
  component: AppShell,
});

const dashboardRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/",
  component: lazyRouteComponent(() => import("./pages/dashboard"), "DashboardPage"),
});

const anomaliesRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/anomalies",
  validateSearch: z.object({
    status: z.enum(["open", "resolved", "all"]).optional().catch(undefined),
    severity: Severity.optional().catch(undefined),
    id: z.uuid().optional().catch(undefined),
  }),
  component: lazyRouteComponent(() => import("./pages/anomalies"), "AnomaliesPage"),
});

const actionsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/actions",
  validateSearch: z.object({
    tab: z.enum(["pending", "history"]).optional().catch(undefined),
    id: z.uuid().optional().catch(undefined),
  }),
  component: lazyRouteComponent(() => import("./pages/actions"), "ActionsPage"),
});

const resourcesRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/resources",
  validateSearch: z.object({
    type: ResourceType.optional().catch(undefined),
    id: z.uuid().optional().catch(undefined),
  }),
  component: lazyRouteComponent(() => import("./pages/resources"), "ResourcesPage"),
});

const costsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/costs",
  validateSearch: z.object({
    hours: z.coerce
      .number()
      .pipe(z.union([z.literal(24), z.literal(72), z.literal(168)]))
      .optional()
      .catch(undefined),
  }),
  component: lazyRouteComponent(() => import("./pages/costs"), "CostsPage"),
});

const recommendationsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/recommendations",
  component: lazyRouteComponent(() => import("./pages/optimise"), "RecommendationsPage"),
});

const whatIfRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/what-if",
  validateSearch: z.object({ resourceId: z.uuid().optional().catch(undefined) }),
  component: lazyRouteComponent(() => import("./pages/optimise"), "WhatIfPage"),
});

const budgetsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/budgets",
  component: lazyRouteComponent(() => import("./pages/govern"), "BudgetsPage"),
});

const complianceRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/compliance",
  component: lazyRouteComponent(() => import("./pages/govern"), "CompliancePage"),
});

const simulatorRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/simulator",
  component: lazyRouteComponent(() => import("./pages/simulator"), "SimulatorPage"),
});

export const SETTINGS_TABS = [
  "organization",
  "members",
  "invites",
  "api-keys",
  "integrations",
] as const;
/** Set by the API when Slack's "Add to Slack" flow returns here. */
export const SLACK_RESULTS = ["connected", "cancelled", "expired", "error"] as const;
const settingsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/settings",
  validateSearch: z.object({
    tab: z.enum(SETTINGS_TABS).optional().catch(undefined),
    slack: z.enum(SLACK_RESULTS).optional().catch(undefined),
  }),
  component: lazyRouteComponent(() => import("./pages/settings"), "SettingsPage"),
});

const routeTree = rootRoute.addChildren([
  signInRoute,
  callbackRoute,
  inviteRoute,
  onboardingRoute,
  appRoute.addChildren([
    dashboardRoute,
    anomaliesRoute,
    actionsRoute,
    resourcesRoute,
    costsRoute,
    recommendationsRoute,
    whatIfRoute,
    budgetsRoute,
    complianceRoute,
    simulatorRoute,
    settingsRoute,
  ]),
]);

export function createAppRouter(queryClient: QueryClient) {
  return createRouter({
    routeTree,
    context: { queryClient },
    defaultPreload: "intent",
    scrollRestoration: true,
  });
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof createAppRouter>;
  }
}

/** Only same-origin paths: never redirect to another site after sign-in. */
export function safeRedirect(target: string | undefined): string {
  if (!target?.startsWith("/") || target.startsWith("//")) return "/";
  return target;
}
