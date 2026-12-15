/**
 * Settings → Integrations: connect Slack and Teams, and route alerts and
 * approval requests to Slack channels, Teams channels and email addresses.
 * Members can see the setup; admins change it.
 */
import { zodResolver } from "@hookform/resolvers/zod";
import { createColumnHelper } from "@tanstack/react-table";
import {
  type Integration,
  type IntegrationsOverview,
  type NotificationChannel,
  useCreateNotificationChannel,
  useCreateTeamsLinkCode,
  useDeleteIntegration,
  useDeleteNotificationChannel,
  useGetIntegrations,
  useListSlackChannels,
  useStartSlackInstall,
  useTestNotificationChannel,
  useUpdateNotificationChannel,
} from "@tesseract/api-client";
import { NotificationEvent, Severity } from "@tesseract/shared";
import {
  BellRing,
  Link2,
  type LucideIcon,
  Mail,
  MessagesSquare,
  Pencil,
  Plus,
  Send,
  Slack as SlackIcon,
  Trash2,
  Unplug,
} from "lucide-react";
import { type ReactNode, useState } from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";
import { ConfirmButton, CopyField } from "@/components/app/controls";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardHeader } from "@/components/ui/card";
import { DataTable } from "@/components/ui/data-table";
import { Dialog, DialogClose, DialogContent } from "@/components/ui/dialog";
import { EmptyState, ErrorPanel, SkeletonRows } from "@/components/ui/feedback";
import { Field, Input, Select } from "@/components/ui/form";
import { Tooltip } from "@/components/ui/menu";
import { invalidatePaths } from "@/lib/api";
import { ago, humanize } from "@/lib/format";
import { useCan } from "@/lib/session";

const PATH = "/api/integrations";
const refresh = () => void invalidatePaths(PATH);

const EVENT_LABEL: Record<NotificationEvent, string> = {
  anomaly: "Anomalies",
  approval: "Approvals",
  action_result: "Action results",
  budget: "Budget alerts",
};
const EVENT_HINT: Record<NotificationEvent, string> = {
  anomaly: "New anomalies at or above the minimum severity",
  approval: "Actions waiting for a decision. Slack and Teams get Approve and Reject buttons.",
  action_result: "An action ran, failed or was rolled back",
  budget: "A budget crossed one of its alert thresholds",
};

const KIND: Record<NotificationChannel["kind"], { label: string; icon: LucideIcon }> = {
  slack: { label: "Slack", icon: SlackIcon },
  teams: { label: "Teams", icon: MessagesSquare },
  email: { label: "Email", icon: Mail },
};

export function IntegrationsTab() {
  const overview = useGetIntegrations();
  if (overview.error)
    return <ErrorPanel error={overview.error} onRetry={() => void overview.refetch()} />;
  if (overview.isPending) {
    return (
      <Card>
        <SkeletonRows rows={6} />
      </Card>
    );
  }
  return (
    <div className="grid gap-4">
      <ConnectionsCard data={overview.data} />
      <ChannelsCard data={overview.data} />
    </div>
  );
}

// ─── Connections ──────────────────────────────────────────────────────────────

function ConnectionsCard({ data }: { data: IntegrationsOverview }) {
  const canManage = useCan("create", "Integration");
  const slack = data.integrations.filter((i) => i.kind === "slack");
  const teams = data.integrations.filter((i) => i.kind === "teams");
  return (
    <Card>
      <CardHeader
        title="Connections"
        description="Where Tesseract can send alerts and ask for approvals. Approvals from Slack and Teams check the clicker's Tesseract role."
      />
      <ul className="divide-y divide-border">
        <ConnectionRow
          icon={SlackIcon}
          name="Slack"
          available={data.slack.available}
          reason={data.slack.reason}
          connected={slack}
          action={
            canManage && data.slack.available ? (
              <ConnectSlackButton again={slack.length > 0} />
            ) : null
          }
          canManage={canManage}
          blurb="Post to channels in your workspace, with Approve and Reject buttons."
        />
        <ConnectionRow
          icon={MessagesSquare}
          name="Microsoft Teams"
          available={data.teams.available}
          reason={data.teams.reason}
          connected={teams}
          action={canManage && data.teams.available ? <LinkTeamsDialog /> : null}
          canManage={canManage}
          blurb="Post Adaptive Cards to a channel, with Approve and Reject buttons."
        />
        <li className="flex flex-wrap items-center gap-3 px-4 py-3">
          <ConnectionIcon icon={Mail} />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium">Email</span>
              {!data.email.available ? (
                <Badge tone="neutral">Not set up</Badge>
              ) : data.email.mode === "log" ? (
                <Tooltip content="No RESEND_API_KEY: messages are written to the API log instead of being sent.">
                  <Badge tone="warning">Development: logged, not sent</Badge>
                </Tooltip>
              ) : (
                <Badge tone="success">Ready</Badge>
              )}
            </div>
            <p className="text-xs text-muted-foreground">
              {data.email.available
                ? "Alerts and approval requests by email. Approving happens in Tesseract, never from a link in the mail."
                : data.email.reason}
            </p>
          </div>
        </li>
      </ul>
    </Card>
  );
}

function ConnectionIcon({ icon: Icon }: { icon: LucideIcon }) {
  return (
    <span className="grid size-8 shrink-0 place-items-center rounded-md border border-border bg-surface-muted">
      <Icon className="size-4" aria-hidden />
    </span>
  );
}

function ConnectionRow(props: {
  icon: LucideIcon;
  name: string;
  blurb: string;
  available: boolean;
  reason: string | null;
  connected: Integration[];
  action: ReactNode;
  canManage: boolean;
}) {
  const remove = useDeleteIntegration({
    mutation: {
      onSuccess: () => {
        toast.success(`${props.name} disconnected`);
        refresh();
      },
    },
  });
  return (
    <li className="flex flex-wrap items-start gap-3 px-4 py-3">
      <ConnectionIcon icon={props.icon} />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium">{props.name}</span>
          {!props.available ? (
            <Badge tone="neutral">Not set up</Badge>
          ) : props.connected.length ? (
            <Badge tone="success">Connected</Badge>
          ) : (
            <Badge tone="outline">Not connected</Badge>
          )}
        </div>
        <p className="text-xs text-muted-foreground">
          {props.available ? props.blurb : props.reason}
        </p>
        {props.connected.length ? (
          <ul className="mt-2 grid gap-1">
            {props.connected.map((i) => (
              <li key={i.id} className="flex items-center gap-2 text-sm">
                <span className="truncate">{i.name}</span>
                <span className="num text-xs text-muted-foreground">{i.externalId}</span>
                {props.canManage ? (
                  <span className="ml-auto">
                    <ConfirmButton
                      icon={<Unplug />}
                      label="Disconnect"
                      title={`Disconnect ${i.name}?`}
                      description={`Its channels stop receiving messages and are removed from Tesseract. ${props.name === "Slack" ? "To remove the app from Slack itself, uninstall it in Slack." : ""}`}
                      confirm="Disconnect"
                      pending={remove.isPending}
                      onConfirm={(close) => remove.mutate({ id: i.id }, { onSuccess: close })}
                    />
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
      {props.action ? <div className="shrink-0">{props.action}</div> : null}
    </li>
  );
}

function ConnectSlackButton({ again }: { again: boolean }) {
  const start = useStartSlackInstall({
    // Slack's consent screen, then back to this tab via the API's callback.
    mutation: { onSuccess: ({ url }) => window.location.assign(url) },
  });
  return (
    <Button
      size="sm"
      variant={again ? "outline" : "primary"}
      loading={start.isPending}
      onClick={() => start.mutate()}
    >
      <SlackIcon /> {again ? "Add another workspace" : "Connect Slack"}
    </Button>
  );
}

function LinkTeamsDialog() {
  const [open, setOpen] = useState(false);
  const create = useCreateTeamsLinkCode();
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        setOpen(o);
        if (!o) {
          create.reset();
          refresh();
        }
      }}
    >
      <Button
        size="sm"
        variant="outline"
        onClick={() => {
          setOpen(true);
          create.mutate();
        }}
      >
        <Link2 /> Link a channel
      </Button>
      <DialogContent
        title="Link a Teams channel"
        description="Do this in Teams, in the channel that should get messages."
      >
        {create.error ? (
          <ErrorPanel error={create.error} className="m-0" />
        ) : !create.data ? (
          <SkeletonRows rows={3} />
        ) : (
          <div className="grid gap-4 text-sm">
            <ol className="grid list-decimal gap-2 pl-5">
              <li>Add the Tesseract app to the team, if it isn't there yet.</li>
              <li>
                In the channel, mention the bot with this code:
                <div className="mt-2">
                  <CopyField value={`@Tesseract link ${create.data.code}`} label="Link message" />
                </div>
              </li>
              <li>Tesseract replies in the thread, and the channel appears below.</li>
            </ol>
            <p className="text-xs text-muted-foreground">
              The code works once and expires {ago(create.data.expiresAt)}.
            </p>
            <div className="flex justify-end">
              <DialogClose asChild>
                <Button>Done</Button>
              </DialogClose>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

// ─── Channels ─────────────────────────────────────────────────────────────────

const col = createColumnHelper<NotificationChannel>();

function ChannelsCard({ data }: { data: IntegrationsOverview }) {
  const canManage = useCan("create", "Integration");
  const test = useTestNotificationChannel({
    mutation: {
      onSuccess: () => {
        toast.success("Test message sent");
        refresh();
      },
    },
  });
  const remove = useDeleteNotificationChannel({
    mutation: {
      onSuccess: () => {
        toast.success("Channel removed");
        refresh();
      },
    },
  });
  const canAdd =
    data.email.available ||
    (data.slack.available && data.integrations.some((i) => i.kind === "slack"));

  const columns = [
    col.accessor("name", {
      header: "Destination",
      cell: (c) => {
        const { icon: Icon, label } = KIND[c.row.original.kind];
        return (
          <div className="flex min-w-0 items-center gap-2">
            <Icon className="size-4 shrink-0 text-muted-foreground" aria-label={label} />
            <div className="min-w-0">
              <div className="truncate font-medium">{c.getValue()}</div>
              {c.row.original.kind !== "teams" && c.row.original.target !== c.getValue() ? (
                <div className="num truncate text-xs text-muted-foreground">
                  {c.row.original.target}
                </div>
              ) : null}
            </div>
          </div>
        );
      },
    }),
    col.accessor("events", {
      header: "Sends",
      enableSorting: false,
      cell: (c) => (
        <div className="flex flex-wrap gap-1">
          {c.getValue().map((e) => (
            <Badge key={e} tone="outline">
              {EVENT_LABEL[e]}
            </Badge>
          ))}
        </div>
      ),
    }),
    col.accessor("minSeverity", {
      header: "Min severity",
      cell: (c) => humanize(c.getValue()),
      meta: { hideOnMobile: true, className: "whitespace-nowrap" },
    }),
    col.accessor((ch) => (ch.enabled ? (ch.lastDelivery?.status ?? "idle") : "paused"), {
      id: "status",
      header: "Status",
      cell: (c) => <DeliveryStatus channel={c.row.original} />,
    }),
    col.display({
      id: "actions",
      header: "",
      cell: (c) =>
        canManage ? (
          <div className="flex justify-end gap-1">
            <Button
              variant="ghost"
              size="sm"
              loading={test.isPending && test.variables?.id === c.row.original.id}
              onClick={() => test.mutate({ id: c.row.original.id })}
            >
              <Send /> Test
            </Button>
            <ChannelDialog data={data} channel={c.row.original} />
            <ConfirmButton
              icon={<Trash2 />}
              label="Remove"
              title={`Stop sending to ${c.row.original.name}?`}
              description="It stops receiving alerts and approval requests. Messages already sent stay where they are."
              confirm="Remove"
              pending={remove.isPending}
              onConfirm={(close) => remove.mutate({ id: c.row.original.id }, { onSuccess: close })}
            />
          </div>
        ) : null,
      meta: { className: "w-px text-right" },
    }),
  ];

  return (
    <Card>
      <CardHeader
        title="Channels"
        description="Each channel gets the events you pick, at or above its minimum severity."
        actions={canManage && canAdd ? <ChannelDialog data={data} /> : null}
      />
      <DataTable
        columns={columns}
        data={data.channels}
        getRowId={(c) => c.id}
        empty={
          <EmptyState
            icon={BellRing}
            title="No channels yet"
            description={
              canManage
                ? "Connect Slack or Teams above, or add an email address, to get alerts and approval requests outside Tesseract."
                : "An admin can route alerts and approval requests to Slack, Teams or email."
            }
          />
        }
      />
    </Card>
  );
}

function DeliveryStatus({ channel }: { channel: NotificationChannel }) {
  if (!channel.enabled) return <Badge tone="neutral">Paused</Badge>;
  const last = channel.lastDelivery;
  if (!last) return <span className="text-xs text-muted-foreground">Nothing sent yet</span>;
  if (last.status === "failed") {
    return (
      <Tooltip content={last.error ?? "Unknown error"}>
        <Badge tone="danger">Failed {ago(last.at)}</Badge>
      </Tooltip>
    );
  }
  return (
    <span className="whitespace-nowrap text-xs text-muted-foreground">Sent {ago(last.at)}</span>
  );
}

// ─── Add / edit ───────────────────────────────────────────────────────────────

const ChannelForm = z
  .object({
    kind: z.enum(["slack", "email"]),
    integrationId: z.string(),
    slackChannel: z.string(),
    email: z.string(),
    name: z.string().trim().max(100),
    events: z.array(NotificationEvent).min(1, "Pick at least one"),
    minSeverity: Severity,
    enabled: z.boolean(),
  })
  .superRefine((v, ctx) => {
    if (v.kind === "email" && !z.email().safeParse(v.email.trim()).success) {
      ctx.addIssue({ code: "custom", path: ["email"], message: "Enter an email address" });
    }
    if (v.kind === "slack" && !v.slackChannel) {
      ctx.addIssue({ code: "custom", path: ["slackChannel"], message: "Pick a channel" });
    }
  });
type ChannelValues = z.infer<typeof ChannelForm>;

function ChannelDialog({
  data,
  channel,
}: {
  data: IntegrationsOverview;
  channel?: NotificationChannel;
}) {
  const editing = Boolean(channel);
  const [open, setOpen] = useState(false);
  const slackWorkspaces = data.slack.available
    ? data.integrations.filter((i) => i.kind === "slack")
    : [];
  const defaults = (): ChannelValues => ({
    kind: slackWorkspaces.length ? "slack" : "email",
    integrationId: slackWorkspaces[0]?.id ?? "",
    slackChannel: "",
    email: "",
    name: channel?.name ?? "",
    events: channel?.events ?? ["anomaly", "approval", "action_result", "budget"],
    minSeverity: channel?.minSeverity ?? "medium",
    enabled: channel?.enabled ?? true,
  });
  const form = useForm<ChannelValues>({
    resolver: zodResolver(ChannelForm),
    defaultValues: defaults(),
  });
  const kind = form.watch("kind");
  const integrationId = form.watch("integrationId");
  const channels = useListSlackChannels(integrationId, {
    query: { enabled: open && !editing && kind === "slack" && Boolean(integrationId) },
  });
  const onDone = (message: string) => {
    toast.success(message);
    refresh();
    setOpen(false);
  };
  const create = useCreateNotificationChannel({
    mutation: { onSuccess: () => onDone("Channel added") },
  });
  const update = useUpdateNotificationChannel({
    mutation: { onSuccess: () => onDone("Channel updated") },
  });
  const e = form.formState.errors;

  const submit = form.handleSubmit((v) => {
    if (channel) {
      update.mutate({
        id: channel.id,
        data: {
          ...(v.name ? { name: v.name } : {}),
          events: v.events,
          minSeverity: v.minSeverity,
          enabled: v.enabled,
        },
      });
      return;
    }
    const picked = channels.data?.data.find((c) => c.id === v.slackChannel);
    create.mutate({
      data:
        v.kind === "slack"
          ? {
              kind: "slack",
              integrationId: v.integrationId,
              target: v.slackChannel,
              name: v.name || (picked ? `#${picked.name}` : v.slackChannel),
              events: v.events,
              minSeverity: v.minSeverity,
              enabled: v.enabled,
            }
          : {
              kind: "email",
              target: v.email.trim(),
              ...(v.name ? { name: v.name } : {}),
              events: v.events,
              minSeverity: v.minSeverity,
              enabled: v.enabled,
            },
    });
  });

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        setOpen(o);
        if (o) form.reset(defaults());
        else {
          create.reset();
          update.reset();
        }
      }}
    >
      {editing ? (
        <Button variant="ghost" size="sm" onClick={() => setOpen(true)}>
          <Pencil /> Edit
        </Button>
      ) : (
        <Button size="sm" onClick={() => setOpen(true)}>
          <Plus /> Add channel
        </Button>
      )}
      <DialogContent
        title={editing ? `Edit ${channel?.name}` : "Add a channel"}
        description={
          editing
            ? `${KIND[channel!.kind].label} · ${channel!.kind === "teams" ? "linked from Teams" : channel!.target}`
            : "Pick where messages go and which ones."
        }
      >
        <form className="grid gap-4" noValidate onSubmit={submit}>
          {!editing ? (
            <>
              <Field label="Send to" htmlFor="ch-kind">
                <Select id="ch-kind" {...form.register("kind")}>
                  {slackWorkspaces.length ? <option value="slack">Slack channel</option> : null}
                  {data.email.available ? <option value="email">Email address</option> : null}
                </Select>
              </Field>
              {kind === "slack" ? (
                <>
                  {slackWorkspaces.length > 1 ? (
                    <Field label="Workspace" htmlFor="ch-ws">
                      <Select id="ch-ws" {...form.register("integrationId")}>
                        {slackWorkspaces.map((w) => (
                          <option key={w.id} value={w.id}>
                            {w.name}
                          </option>
                        ))}
                      </Select>
                    </Field>
                  ) : null}
                  <Field
                    label="Channel"
                    htmlFor="ch-slack"
                    hint="Public channels. For a private one, invite the Tesseract app to it first."
                    error={e.slackChannel?.message}
                  >
                    {channels.error ? (
                      <ErrorPanel error={channels.error} className="m-0" />
                    ) : (
                      <Select
                        id="ch-slack"
                        disabled={channels.isPending}
                        aria-invalid={Boolean(e.slackChannel)}
                        {...form.register("slackChannel")}
                      >
                        <option value="">
                          {channels.isPending ? "Loading channels…" : "Pick a channel"}
                        </option>
                        {(channels.data?.data ?? []).map((c) => (
                          <option key={c.id} value={c.id}>
                            #{c.name}
                          </option>
                        ))}
                      </Select>
                    )}
                  </Field>
                </>
              ) : (
                <Field
                  label="Email address"
                  htmlFor="ch-email"
                  hint="A person or a team list."
                  error={e.email?.message}
                >
                  <Input
                    id="ch-email"
                    type="email"
                    autoComplete="off"
                    aria-invalid={Boolean(e.email)}
                    {...form.register("email")}
                  />
                </Field>
              )}
            </>
          ) : null}

          <Field
            label="Name"
            htmlFor="ch-name"
            hint={editing ? undefined : "Optional. Defaults to the channel or address."}
          >
            <Input id="ch-name" {...form.register("name")} />
          </Field>

          <fieldset className="grid gap-2">
            <legend className="mb-1.5 text-xs font-medium">Send</legend>
            {NotificationEvent.options.map((ev) => (
              <label key={ev} className="flex items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  value={ev}
                  className="mt-0.5 size-4 accent-[var(--color-accent)]"
                  {...form.register("events")}
                />
                <span>
                  {EVENT_LABEL[ev]}
                  <span className="block text-xs text-muted-foreground">{EVENT_HINT[ev]}</span>
                </span>
              </label>
            ))}
            {e.events ? (
              <p className="text-xs text-danger" role="alert">
                {e.events.message}
              </p>
            ) : null}
          </fieldset>

          <Field
            label="Minimum severity"
            htmlFor="ch-sev"
            hint="Applies to anomalies and approvals. Budget alerts count as low (50%) up to critical (100%)."
          >
            <Select id="ch-sev" {...form.register("minSeverity")}>
              {Severity.options.map((s) => (
                <option key={s} value={s}>
                  {humanize(s)}
                </option>
              ))}
            </Select>
          </Field>

          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              className="size-4 accent-[var(--color-accent)]"
              {...form.register("enabled")}
            />
            Enabled
          </label>

          {create.error || update.error ? (
            <ErrorPanel error={(create.error ?? update.error)!} className="m-0" />
          ) : null}

          <div className="flex justify-end gap-2">
            <DialogClose asChild>
              <Button type="button" variant="ghost">
                Cancel
              </Button>
            </DialogClose>
            <Button type="submit" loading={create.isPending || update.isPending}>
              {editing ? "Save" : "Add channel"}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
