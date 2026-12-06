/** Organization settings: name, members and roles, invites, API keys. */
import { zodResolver } from "@hookform/resolvers/zod";
import {
  type ApiKey,
  getGetMeQueryKey,
  type Invite,
  type Member,
  useCreateApiKey,
  useCreateInvite,
  useGetOrganization,
  useLeaveOrganization,
  useListApiKeys,
  useListInvites,
  useListMembers,
  useRemoveMember,
  useRevokeApiKey,
  useRevokeInvite,
  useUpdateMemberRole,
  useUpdateOrganization,
} from "@cloudsnip/api-client";
import { MemberRole } from "@cloudsnip/shared";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { createColumnHelper } from "@tanstack/react-table";
import { Check, Copy, KeyRound, LogOut, MailPlus, Plus, UserMinus, Users } from "lucide-react";
import { type ReactNode, useState } from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";
import { Page, PageHeader } from "@/components/app/page";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { DataTable } from "@/components/ui/data-table";
import { Dialog, DialogClose, DialogContent } from "@/components/ui/dialog";
import { EmptyState, ErrorPanel, SkeletonRows } from "@/components/ui/feedback";
import { Field, Input, Select } from "@/components/ui/form";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/menu";
import { invalidatePaths, queryClient } from "@/lib/api";
import { ago, dateTime, EMPTY, humanize } from "@/lib/format";
import { switchOrg, useCan, useSession } from "@/lib/session";
import type { SETTINGS_TABS } from "@/router";

type Tab = (typeof SETTINGS_TABS)[number];

const ROLE_HELP: Record<MemberRole, string> = {
  viewer: "Sees everything except invites and API keys.",
  approver: "Also approves, rejects and rolls back actions, gives anomaly feedback and runs scans.",
  admin: "Full control: budgets, simulations, members, invites and API keys.",
};

export function SettingsPage() {
  const search = useSearch({ from: "/app/settings" });
  const navigate = useNavigate({ from: "/settings" });
  const canInvite = useCan("read", "Invite");
  const canKeys = useCan("read", "ApiKey");
  const tab: Tab = search.tab ?? "organization";

  return (
    <Page className="max-w-5xl">
      <PageHeader title="Settings" description="Your organization, who can access it and how." />
      <Tabs value={tab} onValueChange={(v) => void navigate({ search: { tab: v as Tab }, replace: true })}>
        <TabsList>
          <TabsTrigger value="organization">Organization</TabsTrigger>
          <TabsTrigger value="members">Members</TabsTrigger>
          {canInvite ? <TabsTrigger value="invites">Invites</TabsTrigger> : null}
          {canKeys ? <TabsTrigger value="api-keys">API keys</TabsTrigger> : null}
        </TabsList>
        <TabsContent value="organization" className="mt-3">
          <OrganizationTab />
        </TabsContent>
        <TabsContent value="members" className="mt-3">
          <MembersTab />
        </TabsContent>
        {canInvite ? (
          <TabsContent value="invites" className="mt-3">
            <InvitesTab />
          </TabsContent>
        ) : null}
        {canKeys ? (
          <TabsContent value="api-keys" className="mt-3">
            <ApiKeysTab />
          </TabsContent>
        ) : null}
      </Tabs>
    </Page>
  );
}

// ─── Shared bits ──────────────────────────────────────────────────────────────

function CopyField({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex gap-2">
      <Input readOnly value={value} aria-label={label} className="num text-xs" onFocus={(e) => e.target.select()} />
      <Button
        type="button"
        variant="outline"
        size="icon"
        aria-label={`Copy ${label.toLowerCase()}`}
        onClick={() =>
          void navigator.clipboard.writeText(value).then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          })
        }
      >
        {copied ? <Check /> : <Copy />}
      </Button>
    </div>
  );
}

function ConfirmButton({
  label,
  title,
  description,
  confirm,
  onConfirm,
  pending,
  icon,
  variant = "ghost",
}: {
  label: string;
  title: string;
  description: string;
  confirm: string;
  onConfirm: (close: () => void) => void;
  pending: boolean;
  icon: ReactNode;
  variant?: "ghost" | "outline";
}) {
  const [open, setOpen] = useState(false);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <Button variant={variant} size="sm" onClick={() => setOpen(true)}>
        {icon}
        {label}
      </Button>
      <DialogContent
        title={title}
        description={description}
        footer={
          <>
            <DialogClose asChild>
              <Button variant="ghost">Cancel</Button>
            </DialogClose>
            <Button variant="danger" loading={pending} onClick={() => onConfirm(() => setOpen(false))}>
              {confirm}
            </Button>
          </>
        }
      />
    </Dialog>
  );
}

function RoleSelect(props: { id: string; value?: MemberRole; onChange?: (r: MemberRole) => void; disabled?: boolean }) {
  return (
    <Select
      id={props.id}
      className="h-7 w-28 text-xs"
      value={props.value}
      disabled={props.disabled}
      onChange={(e) => props.onChange?.(MemberRole.parse(e.target.value))}
    >
      {MemberRole.options.map((r) => (
        <option key={r} value={r}>
          {humanize(r)}
        </option>
      ))}
    </Select>
  );
}

// ─── Organization ─────────────────────────────────────────────────────────────

const OrgForm = z.object({ name: z.string().trim().min(1, "Name your organization").max(200) });

function OrganizationTab() {
  const org = useGetOrganization();
  const canEdit = useCan("update", "Organization");
  const { orgs } = useSession();
  const navigate = useNavigate();
  const form = useForm<z.infer<typeof OrgForm>>({
    resolver: zodResolver(OrgForm),
    values: org.data ? { name: org.data.name } : undefined,
  });
  const update = useUpdateOrganization({
    mutation: {
      onSuccess: () => {
        toast.success("Organization renamed");
        void invalidatePaths("/api/org", "/api/me");
      },
    },
  });
  const leave = useLeaveOrganization({
    mutation: {
      onSuccess: async () => {
        const next = orgs.find((o) => o.id !== org.data?.id);
        toast.success(`You left ${org.data?.name ?? "the organization"}`);
        if (next) switchOrg(next.id);
        await queryClient.invalidateQueries({ queryKey: getGetMeQueryKey(), refetchType: "all" });
        await navigate({ to: next ? "/" : "/onboarding" });
      },
    },
  });

  if (org.error) return <ErrorPanel error={org.error} className="mx-0" />;
  if (!org.data) return <Card><SkeletonRows rows={3} /></Card>;

  return (
    <div className="grid gap-4">
      <Card>
        <CardHeader title="Details" />
        <CardContent>
          <form
            className="grid max-w-md gap-4"
            noValidate
            onSubmit={form.handleSubmit((data) => update.mutate({ data }))}
          >
            <Field label="Name" htmlFor="org-name" error={form.formState.errors.name?.message}>
              <Input id="org-name" disabled={!canEdit} aria-invalid={Boolean(form.formState.errors.name)} {...form.register("name")} />
            </Field>
            <Field label="Slug" htmlFor="org-slug" hint="Used in URLs and the API. Set when the organization was created.">
              <Input id="org-slug" value={org.data.slug} readOnly disabled className="num" />
            </Field>
            <p className="text-xs text-muted-foreground">
              Created {dateTime(org.data.createdAt)} · your role: {humanize(org.data.role)}
            </p>
            {canEdit ? (
              <div>
                <Button type="submit" loading={update.isPending} disabled={!form.formState.isDirty}>
                  Save
                </Button>
              </div>
            ) : null}
          </form>
        </CardContent>
      </Card>
      <Card>
        <CardHeader title="Leave organization" description="You lose access right away. An admin can invite you back." />
        <CardContent>
          <ConfirmButton
            variant="outline"
            icon={<LogOut />}
            label="Leave organization"
            title={`Leave ${org.data.name}?`}
            description="You'll lose access to its dashboards, approvals and settings. The last admin can't leave."
            confirm="Leave"
            pending={leave.isPending}
            onConfirm={() => leave.mutate()}
          />
        </CardContent>
      </Card>
    </div>
  );
}

// ─── Members ──────────────────────────────────────────────────────────────────

const memberCol = createColumnHelper<Member>();

function MembersTab() {
  const members = useListMembers();
  const { user } = useSession();
  const canManage = useCan("update", "Member");
  const canRemove = useCan("delete", "Member");
  const update = useUpdateMemberRole({
    mutation: {
      onSuccess: (m) => {
        toast.success(`${m.name ?? m.email} is now ${humanize(m.role).toLowerCase()}`);
        void invalidatePaths("/api/org/members", "/api/me");
      },
    },
  });
  const remove = useRemoveMember({
    mutation: {
      onSuccess: () => {
        toast.success("Member removed");
        void invalidatePaths("/api/org/members");
      },
    },
  });

  const columns = [
    memberCol.accessor((m) => m.name ?? m.email, {
      id: "name",
      header: "Member",
      cell: (c) => (
        <div className="min-w-0">
          <div className="truncate font-medium">
            {c.row.original.name ?? c.row.original.email}
            {c.row.original.userId === user?.id ? (
              <Badge tone="outline" className="ml-2">
                You
              </Badge>
            ) : null}
          </div>
          {c.row.original.name ? <div className="truncate text-xs text-muted-foreground">{c.row.original.email}</div> : null}
        </div>
      ),
    }),
    memberCol.accessor("role", {
      header: "Role",
      cell: (c) =>
        canManage && c.row.original.userId !== user?.id ? (
          <RoleSelect
            id={`role-${c.row.original.userId}`}
            value={c.getValue()}
            disabled={update.isPending}
            onChange={(role) => update.mutate({ userId: c.row.original.userId, data: { role } })}
          />
        ) : (
          humanize(c.getValue())
        ),
    }),
    memberCol.accessor("lastSeenAt", {
      header: "Last active",
      cell: (c) => (c.getValue() ? ago(c.getValue()) : "Never"),
      meta: { hideOnMobile: true },
    }),
    memberCol.accessor("joinedAt", { header: "Joined", cell: (c) => dateTime(c.getValue()), meta: { hideOnMobile: true } }),
    memberCol.display({
      id: "remove",
      header: "",
      cell: (c) =>
        canRemove && c.row.original.userId !== user?.id ? (
          <ConfirmButton
            icon={<UserMinus />}
            label="Remove"
            title={`Remove ${c.row.original.name ?? c.row.original.email}?`}
            description="They lose access right away. Their past approvals stay in the audit trail."
            confirm="Remove member"
            pending={remove.isPending}
            onConfirm={(close) => remove.mutate({ userId: c.row.original.userId }, { onSuccess: close })}
          />
        ) : null,
      meta: { className: "w-px text-right" },
    }),
  ];

  return (
    <Card>
      <CardHeader
        title="Members"
        description={
          <span className="grid gap-0.5">
            {MemberRole.options.map((r) => (
              <span key={r}>
                <span className="font-medium text-foreground">{humanize(r)}</span>: {ROLE_HELP[r]}
              </span>
            ))}
          </span>
        }
      />
      {members.error ? (
        <ErrorPanel error={members.error} />
      ) : members.isPending ? (
        <SkeletonRows rows={4} />
      ) : (
        <DataTable
          columns={columns}
          data={members.data.data}
          getRowId={(m) => m.userId}
          empty={<EmptyState icon={Users} title="No members" />}
        />
      )}
    </Card>
  );
}

// ─── Invites ──────────────────────────────────────────────────────────────────

const InviteForm = z.object({ email: z.email("Enter an email address"), role: MemberRole });

const INVITE_TONE = { pending: "warning", accepted: "success", revoked: "neutral", expired: "neutral" } as const;
const inviteCol = createColumnHelper<Invite>();

function InvitesTab() {
  const invites = useListInvites();
  const canCreate = useCan("create", "Invite");
  const revoke = useRevokeInvite({
    mutation: {
      onSuccess: () => {
        toast.success("Invite revoked");
        void invalidatePaths("/api/org/invites");
      },
    },
  });
  const columns = [
    inviteCol.accessor("email", { header: "Email", cell: (c) => <span className="font-medium">{c.getValue()}</span> }),
    inviteCol.accessor("role", { header: "Role", cell: (c) => humanize(c.getValue()) }),
    inviteCol.accessor("status", {
      header: "Status",
      cell: (c) => <Badge tone={INVITE_TONE[c.getValue()]}>{humanize(c.getValue())}</Badge>,
    }),
    inviteCol.accessor("expiresAt", {
      header: "Expires",
      cell: (c) => (c.row.original.status === "pending" ? ago(c.getValue()) : EMPTY),
      meta: { hideOnMobile: true },
    }),
    inviteCol.display({
      id: "revoke",
      header: "",
      cell: (c) =>
        c.row.original.status === "pending" && canCreate ? (
          <ConfirmButton
            icon={<UserMinus />}
            label="Revoke"
            title={`Revoke the invite for ${c.row.original.email}?`}
            description="The link stops working. You can send a new one later."
            confirm="Revoke invite"
            pending={revoke.isPending}
            onConfirm={(close) => revoke.mutate({ id: c.row.original.id }, { onSuccess: close })}
          />
        ) : null,
      meta: { className: "w-px text-right" },
    }),
  ];

  return (
    <Card>
      <CardHeader
        title="Invites"
        description="Invite links work once, for the invited email address only."
        actions={canCreate ? <CreateInviteDialog /> : null}
      />
      {invites.error ? (
        <ErrorPanel error={invites.error} />
      ) : invites.isPending ? (
        <SkeletonRows rows={3} />
      ) : (
        <DataTable
          columns={columns}
          data={invites.data.data}
          getRowId={(i) => i.id}
          initialSort={[{ id: "expiresAt", desc: true }]}
          empty={<EmptyState icon={MailPlus} title="No invites" description="Invite teammates to approve actions or view costs." />}
        />
      )}
    </Card>
  );
}

function CreateInviteDialog() {
  const [open, setOpen] = useState(false);
  const form = useForm<z.infer<typeof InviteForm>>({
    resolver: zodResolver(InviteForm),
    defaultValues: { email: "", role: "viewer" },
  });
  const create = useCreateInvite({
    mutation: {
      onSuccess: () => {
        void invalidatePaths("/api/org/invites");
      },
    },
  });
  const role = form.watch("role");
  const close = (o: boolean) => {
    setOpen(o);
    if (!o) {
      create.reset();
      form.reset();
    }
  };
  return (
    <Dialog open={open} onOpenChange={close}>
      <Button size="sm" onClick={() => setOpen(true)}>
        <MailPlus /> Invite
      </Button>
      <DialogContent
        title={create.data ? "Invite created" : "Invite a teammate"}
        description={
          create.data
            ? `Send this link to ${create.data.invite.email}. It's shown only once and expires ${ago(create.data.invite.expiresAt)}.`
            : "They join with the role you pick. You can change it later."
        }
      >
        {create.data ? (
          <>
            <CopyField value={create.data.acceptUrl} label="Invite link" />
            <div className="flex justify-end">
              <DialogClose asChild>
                <Button>Done</Button>
              </DialogClose>
            </div>
          </>
        ) : (
          <form className="grid gap-4" noValidate onSubmit={form.handleSubmit((data) => create.mutate({ data }))}>
            <Field label="Email" htmlFor="inv-email" error={form.formState.errors.email?.message}>
              <Input id="inv-email" type="email" autoFocus aria-invalid={Boolean(form.formState.errors.email)} {...form.register("email")} />
            </Field>
            <Field label="Role" htmlFor="inv-role" hint={ROLE_HELP[role]}>
              <Select id="inv-role" {...form.register("role")}>
                {MemberRole.options.map((r) => (
                  <option key={r} value={r}>
                    {humanize(r)}
                  </option>
                ))}
              </Select>
            </Field>
            <div className="flex justify-end gap-2">
              <DialogClose asChild>
                <Button type="button" variant="ghost">
                  Cancel
                </Button>
              </DialogClose>
              <Button type="submit" loading={create.isPending}>
                Create invite
              </Button>
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

// ─── API keys ─────────────────────────────────────────────────────────────────

const KeyForm = z.object({
  name: z.string().trim().min(1, "Name the key").max(100),
  role: MemberRole,
  expiresInDays: z.union([z.literal(""), z.coerce.number<string>().int().min(1).max(365)]),
});

const keyCol = createColumnHelper<ApiKey>();

function ApiKeysTab() {
  const keys = useListApiKeys();
  const canCreate = useCan("create", "ApiKey");
  const revoke = useRevokeApiKey({
    mutation: {
      onSuccess: () => {
        toast.success("API key revoked");
        void invalidatePaths("/api/org/api-keys");
      },
    },
  });
  const columns = [
    keyCol.accessor("name", {
      header: "Name",
      cell: (c) => (
        <div>
          <div className="font-medium">{c.getValue()}</div>
          <div className="num text-xs text-muted-foreground">{c.row.original.prefix}…</div>
        </div>
      ),
    }),
    keyCol.accessor("role", { header: "Role", cell: (c) => humanize(c.getValue()) }),
    keyCol.accessor((k) => (k.revokedAt ? "revoked" : k.expiresAt && Date.parse(k.expiresAt) < Date.now() ? "expired" : "active"), {
      id: "state",
      header: "Status",
      cell: (c) => <Badge tone={c.getValue() === "active" ? "success" : "neutral"}>{humanize(c.getValue())}</Badge>,
    }),
    keyCol.accessor("lastUsedAt", {
      header: "Last used",
      cell: (c) => (c.getValue() ? ago(c.getValue()) : "Never"),
      meta: { hideOnMobile: true },
    }),
    keyCol.accessor("expiresAt", {
      header: "Expires",
      cell: (c) => (c.getValue() ? dateTime(c.getValue()) : "Never"),
      meta: { hideOnMobile: true },
    }),
    keyCol.display({
      id: "revoke",
      header: "",
      cell: (c) =>
        !c.row.original.revokedAt && canCreate ? (
          <ConfirmButton
            icon={<KeyRound />}
            label="Revoke"
            title={`Revoke "${c.row.original.name}"?`}
            description="Anything using this key stops working immediately. This can't be undone."
            confirm="Revoke key"
            pending={revoke.isPending}
            onConfirm={(close) => revoke.mutate({ id: c.row.original.id }, { onSuccess: close })}
          />
        ) : null,
      meta: { className: "w-px text-right" },
    }),
  ];

  return (
    <Card>
      <CardHeader
        title="API keys"
        description="For CI and scripts. Send as a bearer token. Keys can't manage members, invites or other keys."
        actions={canCreate ? <CreateKeyDialog /> : null}
      />
      {keys.error ? (
        <ErrorPanel error={keys.error} />
      ) : keys.isPending ? (
        <SkeletonRows rows={3} />
      ) : (
        <DataTable
          columns={columns}
          data={keys.data.data}
          getRowId={(k) => k.id}
          empty={<EmptyState icon={KeyRound} title="No API keys" />}
        />
      )}
    </Card>
  );
}

function CreateKeyDialog() {
  const [open, setOpen] = useState(false);
  const form = useForm<z.input<typeof KeyForm>, unknown, z.output<typeof KeyForm>>({
    resolver: zodResolver(KeyForm),
    defaultValues: { name: "", role: "viewer", expiresInDays: "90" },
  });
  const create = useCreateApiKey({
    mutation: { onSuccess: () => void invalidatePaths("/api/org/api-keys") },
  });
  const close = (o: boolean) => {
    setOpen(o);
    if (!o) {
      create.reset();
      form.reset();
    }
  };
  const e = form.formState.errors;
  return (
    <Dialog open={open} onOpenChange={close}>
      <Button size="sm" onClick={() => setOpen(true)}>
        <Plus /> New key
      </Button>
      <DialogContent
        title={create.data ? "Copy your key now" : "New API key"}
        description={
          create.data
            ? "This is the only time the full key is shown. Store it in your secret manager."
            : "Give it the lowest role that does the job."
        }
      >
        {create.data ? (
          <>
            <CopyField value={create.data.key} label="API key" />
            <div className="flex justify-end">
              <DialogClose asChild>
                <Button>I've stored it</Button>
              </DialogClose>
            </div>
          </>
        ) : (
          <form
            className="grid gap-4"
            noValidate
            onSubmit={form.handleSubmit((v) =>
              create.mutate({
                data: { name: v.name, role: v.role, expiresInDays: v.expiresInDays === "" ? undefined : v.expiresInDays },
              }),
            )}
          >
            <Field label="Name" htmlFor="key-name" hint="What uses it, e.g. “CI deploy check”." error={e.name?.message}>
              <Input id="key-name" autoFocus aria-invalid={Boolean(e.name)} {...form.register("name")} />
            </Field>
            <Field label="Role" htmlFor="key-role">
              <Select id="key-role" {...form.register("role")}>
                {MemberRole.options.map((r) => (
                  <option key={r} value={r}>
                    {humanize(r)}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Expires after (days)" htmlFor="key-exp" hint="Leave empty for no expiry." error={e.expiresInDays?.message}>
              <Input id="key-exp" type="number" min={1} max={365} inputMode="numeric" {...form.register("expiresInDays")} />
            </Field>
            <div className="flex justify-end gap-2">
              <DialogClose asChild>
                <Button type="button" variant="ghost">
                  Cancel
                </Button>
              </DialogClose>
              <Button type="submit" loading={create.isPending}>
                Create key
              </Button>
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
