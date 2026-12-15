/**
 * ⌘K / Ctrl+K: jump to any page, resource or pending approval, run a scan,
 * switch organization or theme.
 */

import { useNavigate } from "@tanstack/react-router";
import { useListActions, useListResources, useTriggerScan } from "@tesseract/api-client";
import { Command } from "cmdk";
import { BadgeCheck, Boxes, Building2, Moon, Radar, Sun } from "lucide-react";
import { useTheme } from "next-themes";
import { Dialog as D } from "radix-ui";
import { type ReactNode, useEffect } from "react";
import { toast } from "sonner";
import { create } from "zustand";
import { humanize, money } from "@/lib/format";
import { switchOrg, useAbility, useSession } from "@/lib/session";
import { NAV } from "./nav";

export const useCommandPalette = create<{ open: boolean; setOpen: (open: boolean) => void }>(
  (set) => ({ open: false, setOpen: (open) => set({ open }) }),
);

export function CommandPalette() {
  const { open, setOpen } = useCommandPalette();
  const navigate = useNavigate();
  const ability = useAbility();
  const { orgs, current } = useSession();
  const { resolvedTheme, setTheme } = useTheme();
  const resources = useListResources({ limit: 200 }, { query: { enabled: open } });
  const pending = useListActions(
    { status: "pending_approval", limit: 50 },
    { query: { enabled: open && ability.can("decide", "Action") } },
  );
  const scan = useTriggerScan({
    mutation: { onSuccess: () => toast.success("Scan queued") },
  });

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() === "k" && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        setOpen(!useCommandPalette.getState().open);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [setOpen]);

  const run = (fn: () => void) => {
    setOpen(false);
    fn();
  };

  return (
    <D.Root open={open} onOpenChange={setOpen}>
      <D.Portal>
        <D.Overlay className="fixed inset-0 z-40 bg-black/40 animate-fade-in" />
        <D.Content className="fixed left-1/2 top-[15vh] z-50 w-[calc(100vw-2rem)] max-w-lg -translate-x-1/2 overflow-hidden rounded-lg border border-border bg-surface animate-fade-in">
          <D.Title className="sr-only">Command palette</D.Title>
          <D.Description className="sr-only">Search pages, resources and actions</D.Description>
          <Command label="Command palette" className="flex flex-col">
            <Command.Input
              placeholder="Search pages, resources, approvals…"
              className="h-11 border-b border-border bg-transparent px-4 text-sm outline-none placeholder:text-muted-foreground"
            />
            <Command.List className="max-h-[min(60vh,420px)] overflow-y-auto p-1.5">
              <Command.Empty className="px-3 py-6 text-center text-sm text-muted-foreground">
                No matches.
              </Command.Empty>

              <Group heading="Pages">
                {NAV.flatMap((g) => g.items)
                  .filter((i) => !i.requires || ability.can(...i.requires))
                  .map((item) => (
                    <Item
                      key={item.to}
                      value={`page ${item.label} ${item.keywords ?? ""}`}
                      icon={<item.icon />}
                      onSelect={() => run(() => navigate({ to: item.to }))}
                    >
                      {item.label}
                    </Item>
                  ))}
              </Group>

              {pending.data?.data.length ? (
                <Group heading="Waiting for approval">
                  {pending.data.data.map((a) => (
                    <Item
                      key={a.id}
                      value={`approve ${a.actionType} ${a.resource.name ?? ""} ${a.resource.externalId}`}
                      icon={<BadgeCheck />}
                      onSelect={() =>
                        run(() =>
                          navigate({ to: "/actions", search: { tab: "pending", id: a.id } }),
                        )
                      }
                      hint={money(a.savingsMonthlyProjected)}
                    >
                      {humanize(a.actionType)} · {a.resource.name ?? a.resource.externalId}
                    </Item>
                  ))}
                </Group>
              ) : null}

              <Group heading="Actions">
                {ability.can("trigger", "Scan") ? (
                  <Item
                    value="run scan now collect"
                    icon={<Radar />}
                    onSelect={() => run(() => scan.mutate())}
                  >
                    Run a scan now
                  </Item>
                ) : null}
                <Item
                  value="toggle theme dark light"
                  icon={resolvedTheme === "dark" ? <Sun /> : <Moon />}
                  onSelect={() => run(() => setTheme(resolvedTheme === "dark" ? "light" : "dark"))}
                >
                  Switch to {resolvedTheme === "dark" ? "light" : "dark"} theme
                </Item>
                {orgs
                  .filter((o) => o.id !== current?.id)
                  .map((o) => (
                    <Item
                      key={o.id}
                      value={`switch organization ${o.name}`}
                      icon={<Building2 />}
                      onSelect={() => run(() => switchOrg(o.id))}
                    >
                      Switch to {o.name}
                    </Item>
                  ))}
              </Group>

              {resources.data?.data.length ? (
                <Group heading="Resources">
                  {resources.data.data.map((r) => (
                    <Item
                      key={r.id}
                      value={`resource ${r.name ?? ""} ${r.externalId} ${r.resourceType}`}
                      icon={<Boxes />}
                      onSelect={() =>
                        run(() => navigate({ to: "/resources", search: { id: r.id } }))
                      }
                      hint={humanize(r.resourceType)}
                    >
                      {r.name ?? r.externalId}
                    </Item>
                  ))}
                </Group>
              ) : null}
            </Command.List>
          </Command>
        </D.Content>
      </D.Portal>
    </D.Root>
  );
}

function Group({ heading, children }: { heading: string; children: ReactNode }) {
  return (
    <Command.Group
      heading={heading}
      className="[&_[cmdk-group-heading]]:eyebrow [&_[cmdk-group-heading]]:px-2.5 [&_[cmdk-group-heading]]:py-1.5"
    >
      {children}
    </Command.Group>
  );
}

function Item({
  value,
  icon,
  children,
  hint,
  onSelect,
}: {
  value: string;
  icon: ReactNode;
  children: ReactNode;
  hint?: string;
  onSelect: () => void;
}) {
  return (
    <Command.Item
      value={value}
      onSelect={onSelect}
      className="flex cursor-default items-center gap-2.5 rounded-md px-2.5 py-2 text-sm data-[selected=true]:bg-surface-muted [&_svg]:size-4 [&_svg]:text-muted-foreground"
    >
      {icon}
      <span className="flex-1 truncate">{children}</span>
      {hint ? <span className="num text-xs text-muted-foreground">{hint}</span> : null}
    </Command.Item>
  );
}
