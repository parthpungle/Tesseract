/**
 * Signed-in layout: sidebar, top bar and the current page. Waits for the
 * user's memberships, sends people without an organization to onboarding,
 * and keeps the realtime connection open for the current one.
 */
import { useGetDashboardSummary, useGetPipelineStatus } from "@cloudsnip/api-client";
import { Link, Navigate, Outlet, useRouterState } from "@tanstack/react-router";
import {
  Building2,
  Check,
  ChevronsUpDown,
  LogOut,
  Menu as MenuIcon,
  Monitor,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Rows3,
  Scissors,
  Search,
  Sun,
} from "lucide-react";
import { Dialog as D } from "radix-ui";
import { useTheme } from "next-themes";
import { useEffect, useState } from "react";
import { signOut } from "@/lib/auth";
import { ago, humanize } from "@/lib/format";
import { usePrefs } from "@/lib/org";
import { useRealtime, useRealtimeStatus } from "@/lib/realtime";
import { switchOrg, useAbility, useSession } from "@/lib/session";
import { cn } from "@/lib/utils";
import { Button } from "../ui/button";
import { ErrorPanel, Skeleton } from "../ui/feedback";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuLabel,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
  Tooltip,
} from "../ui/menu";
import { CommandPalette, useCommandPalette } from "./command-palette";
import { NAV } from "./nav";

export function AppShell() {
  const session = useSession();
  const density = usePrefs((s) => s.density);
  useRealtime(session.ready ? (session.current?.id ?? null) : null);

  useEffect(() => {
    document.documentElement.dataset.density = density;
  }, [density]);

  if (session.me.isPending) return <ShellSkeleton />;
  if (session.me.isError) {
    return <ErrorPanel error={session.me.error} onRetry={() => session.me.refetch()} />;
  }
  // Wait for a refetch in flight (e.g. right after creating or joining an org).
  if (session.orgs.length === 0) {
    return session.me.isFetching ? <ShellSkeleton /> : <Navigate to="/onboarding" />;
  }

  return (
    <div className="flex min-h-dvh">
      <Sidebar className="hidden md:flex" />
      <div className="flex min-w-0 flex-1 flex-col">
        <TopBar />
        <main id="main" className="flex-1">
          {session.ready ? <Outlet /> : null}
        </main>
      </div>
      <CommandPalette />
    </div>
  );
}

function ShellSkeleton() {
  return (
    <div className="flex min-h-dvh" role="status" aria-busy="true" aria-label="Loading">
      <div className="hidden w-56 border-r border-border p-3 md:block">
        <Skeleton className="mb-6 h-7" />
        {Array.from({ length: 8 }, (_, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: static placeholders.
          <Skeleton key={i} className="mb-2 h-6" />
        ))}
      </div>
      <div className="flex-1 p-6">
        <Skeleton className="mb-6 h-8 w-64" />
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          {Array.from({ length: 4 }, (_, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: static placeholders.
            <Skeleton key={i} className="h-24" />
          ))}
        </div>
      </div>
    </div>
  );
}

// ─── Sidebar ──────────────────────────────────────────────────────────────────

function Sidebar({ className, onNavigate }: { className?: string; onNavigate?: () => void }) {
  const collapsed = usePrefs((s) => s.sidebarCollapsed) && !onNavigate;
  const toggle = usePrefs((s) => s.toggleSidebar);
  const ability = useAbility();
  const { data: summary } = useGetDashboardSummary({ query: { refetchInterval: 60_000 } });
  const pending = summary?.pendingApprovals ?? 0;

  return (
    <nav
      aria-label="Main"
      className={cn(
        "sticky top-0 h-dvh shrink-0 flex-col border-r border-border bg-surface",
        collapsed ? "w-14" : "w-56",
        className,
      )}
    >
      <div className="flex h-12 items-center gap-2 border-b border-border px-3">
        <div className="grid size-7 shrink-0 place-items-center rounded-md bg-accent text-accent-foreground">
          <Scissors className="size-4" aria-hidden />
        </div>
        {collapsed ? null : <span className="font-semibold tracking-tight">CloudSnip</span>}
      </div>
      <div className="flex-1 overflow-y-auto px-2 py-3">
        {NAV.map(({ group, items }) => {
          const visible = items.filter((i) => !i.requires || ability.can(...i.requires));
          if (visible.length === 0) return null;
          return (
            <div key={group} className="mb-4">
              {collapsed ? null : <div className="eyebrow mb-1 px-2">{group}</div>}
              <ul className="grid gap-0.5">
                {visible.map((item) => {
                  const count = item.badge === "pendingApprovals" ? pending : 0;
                  const link = (
                    <Link
                      to={item.to}
                      onClick={onNavigate}
                      activeOptions={{ exact: item.to === "/" }}
                      className="relative flex h-8 items-center gap-2.5 rounded-md px-2 text-sm text-muted-foreground hover:bg-surface-muted hover:text-foreground data-[status=active]:bg-accent-soft data-[status=active]:font-medium data-[status=active]:text-foreground"
                    >
                      <item.icon className="size-4 shrink-0" aria-hidden />
                      {collapsed ? (
                        <span className="sr-only">{item.label}</span>
                      ) : (
                        <span className="flex-1 truncate">{item.label}</span>
                      )}
                      {count > 0 ? (
                        <span
                          className={cn(
                            "num rounded-sm bg-warning-soft px-1.5 text-[11px] font-medium text-warning",
                            collapsed && "absolute -right-1 -top-1 px-1 text-[10px]",
                          )}
                        >
                          {count}
                          <span className="sr-only"> pending</span>
                        </span>
                      ) : null}
                    </Link>
                  );
                  return (
                    <li key={item.to}>
                      {collapsed ? <Tooltip content={item.label}>{link}</Tooltip> : link}
                    </li>
                  );
                })}
              </ul>
            </div>
          );
        })}
      </div>
      {onNavigate ? null : (
        <div className="border-t border-border p-2">
          <Button
            variant="ghost"
            size="sm"
            className="w-full justify-start"
            onClick={toggle}
            aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
          >
            {collapsed ? <PanelLeftOpen /> : <PanelLeftClose />}
            {collapsed ? null : "Collapse"}
          </Button>
        </div>
      )}
    </nav>
  );
}

function MobileNav() {
  const [open, setOpen] = useState(false);
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  // biome-ignore lint/correctness/useExhaustiveDependencies: close the drawer whenever the route changes.
  useEffect(() => setOpen(false), [pathname]);
  return (
    <D.Root open={open} onOpenChange={setOpen}>
      <D.Trigger asChild>
        <Button variant="ghost" size="icon" className="md:hidden" aria-label="Open navigation">
          <MenuIcon />
        </Button>
      </D.Trigger>
      <D.Portal>
        <D.Overlay className="fixed inset-0 z-40 bg-black/40" />
        <D.Content className="fixed inset-y-0 left-0 z-50 flex animate-fade-in">
          <D.Title className="sr-only">Navigation</D.Title>
          <D.Description className="sr-only">Main navigation</D.Description>
          <Sidebar className="flex" onNavigate={() => setOpen(false)} />
        </D.Content>
      </D.Portal>
    </D.Root>
  );
}

// ─── Top bar ──────────────────────────────────────────────────────────────────

function TopBar() {
  const palette = useCommandPalette();
  return (
    <header className="sticky top-0 z-30 flex h-12 items-center gap-2 border-b border-border bg-background/95 px-3 backdrop-blur md:px-4">
      <MobileNav />
      <OrgSwitcher />
      <div className="flex-1" />
      <Button
        variant="outline"
        size="sm"
        className="hidden w-56 justify-start text-muted-foreground sm:inline-flex"
        onClick={() => palette.setOpen(true)}
      >
        <Search />
        <span className="flex-1 text-left">Search or jump to…</span>
        <kbd className="num rounded-sm border border-border px-1 text-[10px]">⌘K</kbd>
      </Button>
      <Button
        variant="ghost"
        size="icon"
        className="sm:hidden"
        onClick={() => palette.setOpen(true)}
        aria-label="Search"
      >
        <Search />
      </Button>
      <PipelineHealth />
      <UserMenu />
    </header>
  );
}

function OrgSwitcher() {
  const { orgs, current } = useSession();
  return (
    <Menu>
      <MenuTrigger asChild>
        <Button variant="ghost" size="sm" className="max-w-56 gap-2 px-2">
          <Building2 className="text-muted-foreground" />
          <span className="truncate font-medium">{current?.name}</span>
          <ChevronsUpDown className="text-muted-foreground" />
        </Button>
      </MenuTrigger>
      <MenuContent align="start" className="w-64">
        <MenuLabel>Organizations</MenuLabel>
        {orgs.map((o) => (
          <MenuItem key={o.id} onSelect={() => o.id !== current?.id && switchOrg(o.id)}>
            <span className="flex-1 truncate">{o.name}</span>
            <span className="text-xs text-muted-foreground">{humanize(o.role)}</span>
            {o.id === current?.id ? <Check className="!text-accent" aria-label="Current" /> : null}
          </MenuItem>
        ))}
        <MenuSeparator />
        <MenuItem asChild>
          <Link to="/onboarding">
            <Plus /> New organization
          </Link>
        </MenuItem>
      </MenuContent>
    </Menu>
  );
}

/** Pipeline and realtime health as one dot; details on hover. */
function PipelineHealth() {
  const { data } = useGetPipelineStatus({ query: { refetchInterval: 30_000 } });
  const live = useRealtimeStatus((s) => s.state);
  const failed = data?.lastRunStatus === "failed";
  const tone = failed ? "bg-danger" : live === "live" ? "bg-success" : "bg-warning";
  const label = failed
    ? "Last pipeline run failed"
    : live === "live"
      ? "Pipeline healthy, live updates on"
      : live === "connecting"
        ? "Connecting to live updates"
        : "Live updates offline";
  return (
    <Tooltip
      content={
        <div className="grid gap-0.5">
          <span className="font-medium">{label}</span>
          {data?.lastRunAt ? <span>Last run {ago(data.lastRunAt)}</span> : null}
          {data?.lastError ? <span>{data.lastError}</span> : null}
          {data ? <span>Worker: {data.workerMode}</span> : null}
        </div>
      }
    >
      <button
        type="button"
        className="flex h-8 items-center gap-2 rounded-md px-2 text-xs text-muted-foreground hover:bg-surface-muted"
        aria-label={label}
      >
        <span className={cn("size-2 rounded-full", tone, data?.isRunning && "animate-pulse")} />
        <span className="hidden lg:inline">{data?.isRunning ? "Scanning…" : humanize(live)}</span>
      </button>
    </Tooltip>
  );
}

function UserMenu() {
  const { user } = useSession();
  const { theme, setTheme } = useTheme();
  const { density, setDensity } = usePrefs();
  const initials = (user?.name ?? user?.email ?? "?")
    .split(/[\s@.]+/)
    .slice(0, 2)
    .map((s) => s[0]?.toUpperCase())
    .join("");
  return (
    <Menu>
      <MenuTrigger asChild>
        <Button variant="ghost" size="icon" aria-label="Account menu">
          <span className="grid size-7 place-items-center rounded-full bg-accent-soft text-xs font-semibold text-accent">
            {initials}
          </span>
        </Button>
      </MenuTrigger>
      <MenuContent className="w-60">
        <div className="px-2 py-1.5">
          <div className="truncate text-sm font-medium">{user?.name ?? user?.email}</div>
          {user?.name ? (
            <div className="truncate text-xs text-muted-foreground">{user.email}</div>
          ) : null}
        </div>
        <MenuSeparator />
        <MenuLabel>Theme</MenuLabel>
        <MenuRadioGroup value={theme ?? "system"} onValueChange={setTheme}>
          <MenuRadioItem value="light">
            <Sun className="size-4 text-muted-foreground" /> Light
          </MenuRadioItem>
          <MenuRadioItem value="dark">
            <Moon className="size-4 text-muted-foreground" /> Dark
          </MenuRadioItem>
          <MenuRadioItem value="system">
            <Monitor className="size-4 text-muted-foreground" /> System
          </MenuRadioItem>
        </MenuRadioGroup>
        <MenuLabel>Density</MenuLabel>
        <MenuRadioGroup value={density} onValueChange={(v) => setDensity(v as typeof density)}>
          <MenuRadioItem value="comfortable">
            <Rows3 className="size-4 text-muted-foreground" /> Comfortable
          </MenuRadioItem>
          <MenuRadioItem value="compact">
            <Rows3 className="size-4 text-muted-foreground" /> Compact
          </MenuRadioItem>
        </MenuRadioGroup>
        <MenuSeparator />
        <MenuItem onSelect={() => void signOut()}>
          <LogOut /> Sign out
        </MenuItem>
      </MenuContent>
    </Menu>
  );
}
