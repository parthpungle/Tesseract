# Notifications: Slack, Microsoft Teams and email

CloudSnip sends alerts and approval requests outside the app, and lets
approvers approve or reject straight from Slack and Teams. Everything here is
optional: a server without these settings shows the integration as "Not set
up" in **Settings → Integrations**.

| | Slack | Teams | Email |
|---|---|---|---|
| Sends | Block Kit messages | Adaptive Cards | HTML + text |
| Approve / reject | Buttons in the message | `Action.Execute` buttons on the card | Link to CloudSnip only |
| Updated in place | Yes | Yes | No (results arrive as new mail) |
| Connected by | Admin clicks **Connect Slack** (OAuth) | Admin sends the bot a one-time link code | Admin adds an address |

## How it works

- **Routing.** Each organization has *channels* (a Slack channel, a Teams
  channel or an email address). Each channel picks events (anomalies,
  approvals, action results, budget alerts), a minimum severity, and can be
  paused. Budget alerts count as low (50 %) up to critical (100 %).
- **Delivery.** Pipeline events and decisions queue a `notify` job (BullMQ in
  production, in-process with `WORKER_MODE=embedded`). The job renders the
  current state, sends to matching channels and records each message in
  `notification_deliveries`. A retried job never sends a message twice.
- **Approval cards stay current.** When an action is approved (anywhere),
  runs, fails, is rolled back or expires, its Slack/Teams card is edited in
  place and its buttons disappear.
- **Who may click.** A click names an organization and an action. CloudSnip
  only acts if the workspace (Slack) or channel (Teams) is connected to that
  organization, and the person who clicked is a member, matched by email,
  with the approver or admin role. Anyone else gets a private explanation and
  nothing changes. Decisions are recorded with actor `slack` or `teams` and
  the member's user id, next to web and API-key decisions in the audit trail.
- **Email never approves.** Mail scanners open links, so approval emails link
  to the action in CloudSnip instead of carrying approve/reject links.
- **Secrets.** Slack bot tokens are stored AES-256-GCM encrypted with
  `SECRETS_KEY`; the API never returns them. Teams uses the bot's own
  credentials from the environment. Only admins signed in as people (not API
  keys) can change integrations or channels.

## Environment

Give the API **and** the worker the same values (the worker sends, the API
receives callbacks and sends test messages and invite emails).

| Variable | |
|---|---|
| `SECRETS_KEY` | 32 random bytes, base64: `openssl rand -base64 32`. Required in production when Slack is configured. Changing it means reconnecting Slack. |
| `WEB_APP_URL` | Links in messages, e.g. `https://app.example.com`. |
| `PUBLIC_API_URL` | The API's public URL; Slack's OAuth redirect is `PUBLIC_API_URL/integrations/slack/oauth/callback`. |
| `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET`, `SLACK_SIGNING_SECRET` | From the Slack app's **Basic Information** page. All three enable Slack. |
| `TEAMS_APP_ID`, `TEAMS_APP_PASSWORD` | The Azure Bot's Microsoft App ID and a client secret. Both enable Teams. |
| `TEAMS_APP_TENANT_ID` | Set for single-tenant bots (the default for new Azure Bot registrations). |
| `RESEND_API_KEY`, `EMAIL_FROM` | Resend API key and a sender on a domain verified in Resend. Without a key, development servers write emails to the log and production sends none. |

## Slack

1. Create an app at <https://api.slack.com/apps> → **From an app manifest**,
   and paste this (replace the host):

   ```yaml
   display_information:
     name: CloudSnip
     description: Cloud cost anomalies and approvals
   features:
     bot_user:
       display_name: CloudSnip
       always_online: false
   oauth_config:
     redirect_urls:
       - https://api.example.com/integrations/slack/oauth/callback
     scopes:
       bot:
         - chat:write
         - chat:write.public
         - channels:read
         - users:read
         - users:read.email
   settings:
     interactivity:
       is_enabled: true
       request_url: https://api.example.com/integrations/slack/interactions
     org_deploy_enabled: false
     socket_mode_enabled: false
     token_rotation_enabled: false
   ```

2. Copy the client id, client secret and signing secret into the env vars.
3. To let other organizations' workspaces install it, turn on
   **Manage Distribution → Public distribution**. Without it, only the
   workspace that owns the app can connect.
4. In CloudSnip: **Settings → Integrations → Connect Slack**, approve in
   Slack, then **Add channel**. Use **Test** to check delivery.

`users:read.email` is how CloudSnip matches the person who clicked to a
CloudSnip member. Private channels work once the CloudSnip app is invited to
them; the picker lists public channels.

## Microsoft Teams

1. In Azure, create an **Azure Bot** (single tenant is the default). Note its
   Microsoft App ID, create a client secret, and set the messaging endpoint to
   `https://api.example.com/integrations/teams/messages`. Enable the
   **Microsoft Teams** channel.
2. Set `TEAMS_APP_ID`, `TEAMS_APP_PASSWORD` and, for single tenant,
   `TEAMS_APP_TENANT_ID`.
3. Package a Teams app whose manifest declares the bot (`bots[].botId` = the
   App ID, scopes `team` and `groupChat`) and upload it to your tenant (Teams
   admin center, or **Apps → Manage your apps → Upload an app**).
4. In CloudSnip: **Settings → Integrations → Teams → Link a channel**. In the
   Teams channel, send `@CloudSnip link ABCD-EFGH`. The bot replies, and the
   channel appears in CloudSnip. Codes work once and expire after 30 minutes.

Requests to the messaging endpoint must carry a Bot Framework token for this
bot (issuer `https://api.botframework.com`, audience = App ID, matching
service URL). Outgoing calls only go to Bot Connector hosts.

## Email (Resend)

Create an API key at <https://resend.com>, verify your sending domain, and set
`RESEND_API_KEY` and `EMAIL_FROM`. Invites are emailed too (the invite dialog
still shows the link, in case mail is slow or filtered).

## Local development

`pnpm dev:demo` runs with no integrations configured: Slack and Teams show as
not set up, and email channels work in **log** mode (messages appear in the API
log). To try Slack or Teams locally, expose the API with a tunnel (for example
`cloudflared tunnel --url http://localhost:4100`), use the tunnel URL as
`PUBLIC_API_URL` and in the Slack manifest / bot endpoint, and set the
variables above.
