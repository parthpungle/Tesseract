/**
 * Notification settings shared by the API (Slack/Teams callbacks, invite
 * emails, test messages) and whatever runs the pipeline (alerts and
 * approvals). Every integration is optional: unconfigured ones are simply
 * unavailable in the UI.
 */
import { z } from "zod";
import { type EmailSender, LogSender, ResendSender } from "./email";
import { SecretBox } from "./secrets";
import { SlackClient } from "./slack";
import { type BotTokenVerifier, botFrameworkVerifier, TeamsClient } from "./teams";

export const NotifyEnv = z.object({
  /** 32 random bytes, base64 (`openssl rand -base64 32`). Encrypts Slack tokens, signs OAuth state. */
  SECRETS_KEY: z.string().optional(),
  /** Web app base URL, for links in messages. */
  WEB_APP_URL: z.url().default("http://localhost:5173"),
  /** Public URL of this API, for the Slack OAuth redirect. */
  PUBLIC_API_URL: z.url().default("http://localhost:4100"),
  SLACK_CLIENT_ID: z.string().optional(),
  SLACK_CLIENT_SECRET: z.string().optional(),
  SLACK_SIGNING_SECRET: z.string().optional(),
  /** Azure Bot registration: Microsoft App ID and client secret. */
  TEAMS_APP_ID: z.string().optional(),
  TEAMS_APP_PASSWORD: z.string().optional(),
  /** Set for single-tenant bots (the default for new Azure Bot registrations). */
  TEAMS_APP_TENANT_ID: z.string().optional(),
  RESEND_API_KEY: z.string().optional(),
  /** e.g. `CloudSnip <alerts@yourdomain.com>`, on a domain verified in Resend. */
  EMAIL_FROM: z.string().default("CloudSnip <onboarding@resend.dev>"),
});
export type NotifyEnv = z.infer<typeof NotifyEnv>;

/**
 * Development-only key so local runs work without setup. Production refuses
 * to start with it when anything needs encrypting.
 */
const DEV_SECRETS_KEY = "Y2xvdWRzbmlwLWxvY2FsLWRldi1zZWNyZXRzLWtleSE=";

export interface NotifyServices {
  webAppUrl: string;
  publicApiUrl: string;
  secrets: SecretBox;
  slack: { client: SlackClient; signingSecret: string } | null;
  teams: { client: TeamsClient; appId: string; verify: BotTokenVerifier } | null;
  /** Null in production without RESEND_API_KEY: email channels and invite emails are off. */
  email: EmailSender | null;
}

export function createNotifyServices(
  env: NotifyEnv,
  opts: {
    production: boolean;
    log: (obj: object, msg: string) => void;
    fetch?: typeof fetch;
    /** Override Bot Framework token checks (tests). */
    verifyTeamsToken?: BotTokenVerifier;
  },
): NotifyServices {
  const slackConfigured = Boolean(
    env.SLACK_CLIENT_ID && env.SLACK_CLIENT_SECRET && env.SLACK_SIGNING_SECRET,
  );
  if (opts.production && slackConfigured && !env.SECRETS_KEY) {
    throw new Error("SECRETS_KEY is required in production when Slack is configured");
  }
  const teamsConfigured = Boolean(env.TEAMS_APP_ID && env.TEAMS_APP_PASSWORD);

  return {
    webAppUrl: env.WEB_APP_URL.replace(/\/$/, ""),
    publicApiUrl: env.PUBLIC_API_URL.replace(/\/$/, ""),
    secrets: new SecretBox(env.SECRETS_KEY ?? DEV_SECRETS_KEY),
    slack: slackConfigured
      ? {
          client: new SlackClient({
            clientId: env.SLACK_CLIENT_ID!,
            clientSecret: env.SLACK_CLIENT_SECRET!,
            fetch: opts.fetch,
          }),
          signingSecret: env.SLACK_SIGNING_SECRET!,
        }
      : null,
    teams: teamsConfigured
      ? {
          client: new TeamsClient({
            appId: env.TEAMS_APP_ID!,
            appPassword: env.TEAMS_APP_PASSWORD!,
            tenantId: env.TEAMS_APP_TENANT_ID ?? null,
            fetch: opts.fetch,
          }),
          appId: env.TEAMS_APP_ID!,
          verify: opts.verifyTeamsToken ?? botFrameworkVerifier(env.TEAMS_APP_ID!),
        }
      : null,
    email: env.RESEND_API_KEY
      ? new ResendSender({ apiKey: env.RESEND_API_KEY, from: env.EMAIL_FROM, fetch: opts.fetch })
      : opts.production
        ? null
        : new LogSender(opts.log),
  };
}
