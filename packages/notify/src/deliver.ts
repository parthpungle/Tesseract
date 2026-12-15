/**
 * Send a notice to one destination, or update a message sent earlier.
 * Callers resolve stored channels and integrations into a ChannelTarget.
 */
import type { NotifyServices } from "./config";
import { renderNoticeEmail } from "./email";
import type { Notice } from "./notice";
import { slackMessage } from "./slack";
import { teamsCard } from "./teams";

export type ChannelTarget =
  | { kind: "slack"; channel: string; botToken: string }
  | { kind: "teams"; serviceUrl: string; conversationId: string }
  | { kind: "email"; to: string };

export class NotConfiguredError extends Error {
  constructor(kind: string) {
    super(`${kind} isn't configured on this server`);
  }
}

/** Returns a reference for later updates (Slack `channel:ts`, Teams activity id, email id). */
export async function deliver(
  s: NotifyServices,
  t: ChannelTarget,
  n: Notice,
): Promise<string | null> {
  switch (t.kind) {
    case "slack": {
      if (!s.slack) throw new NotConfiguredError("Slack");
      const res = await s.slack.client.postMessage(t.botToken, t.channel, slackMessage(n));
      return `${res.channel}:${res.ts}`;
    }
    case "teams": {
      if (!s.teams) throw new NotConfiguredError("Teams");
      return s.teams.client.sendCard(t, teamsCard(n));
    }
    case "email": {
      if (!s.email) throw new NotConfiguredError("Email");
      return (await s.email.send(renderNoticeEmail(n, t.to))).id;
    }
  }
}

/** Update a Slack or Teams message in place. Email can't be edited: returns false. */
export async function redeliver(
  s: NotifyServices,
  t: ChannelTarget,
  ref: string,
  n: Notice,
): Promise<boolean> {
  switch (t.kind) {
    case "slack": {
      if (!s.slack) throw new NotConfiguredError("Slack");
      const i = ref.lastIndexOf(":");
      await s.slack.client.updateMessage(
        t.botToken,
        ref.slice(0, i),
        ref.slice(i + 1),
        slackMessage(n),
      );
      return true;
    }
    case "teams": {
      if (!s.teams) throw new NotConfiguredError("Teams");
      await s.teams.client.updateCard(t, ref, teamsCard(n));
      return true;
    }
    case "email":
      return false;
  }
}
