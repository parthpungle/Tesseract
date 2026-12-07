// Pragmas, not tsconfig: tsx (apps/api, apps/worker) only applies a tsconfig
// jsx setting to files that config includes, and this package is not one.
/** @jsxRuntime automatic */
/** @jsxImportSource react */
/**
 * Email through Resend. Templates are React components rendered to static
 * HTML with table layout and inline styles (what email clients support);
 * the plain-text part is written from the same data.
 *
 * (@react-email/components is no longer supported, and its successor bundles
 * a preview CLI into runtime dependencies, so the few layout pieces needed
 * live here.)
 *
 * Approval emails link to CloudSnip rather than carrying approve/reject
 * links: mail scanners open links in messages, and a GET that approves an
 * action would let them do it. Slack and Teams buttons are POSTs signed by
 * the platform, so they can act directly.
 */
import type { CSSProperties, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Notice } from "./notice";

export interface EmailMessage {
  to: string;
  subject: string;
  html: string;
  text: string;
}

export interface EmailSender {
  /** `log` writes messages to the server log instead of sending them (development). */
  readonly mode: "resend" | "log";
  send(msg: EmailMessage): Promise<{ id: string | null }>;
}

export class ResendSender implements EmailSender {
  readonly mode = "resend" as const;
  private readonly fetch: typeof fetch;

  constructor(private readonly opts: { apiKey: string; from: string; fetch?: typeof fetch }) {
    this.fetch = opts.fetch ?? fetch;
  }

  async send(msg: EmailMessage) {
    const res = await this.fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.opts.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        from: this.opts.from,
        to: [msg.to],
        subject: msg.subject,
        html: msg.html,
        text: msg.text,
      }),
    });
    const json = (await res.json().catch(() => ({}))) as { id?: string; message?: string };
    if (!res.ok) {
      throw new Error(`Resend failed (${res.status}): ${json.message ?? "unknown error"}`);
    }
    return { id: json.id ?? null };
  }
}

export class LogSender implements EmailSender {
  readonly mode = "log" as const;
  constructor(private readonly log: (obj: object, msg: string) => void) {}

  async send(msg: EmailMessage) {
    this.log(
      { to: msg.to, subject: msg.subject, text: msg.text },
      "email logged, not sent (no RESEND_API_KEY)",
    );
    return { id: null };
  }
}

// ─── Layout ───────────────────────────────────────────────────────────────────

const font =
  "'IBM Plex Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif";

const st = {
  body: { backgroundColor: "#f4f4f5", fontFamily: font, margin: 0, padding: "24px 12px" },
  card: {
    backgroundColor: "#ffffff",
    border: "1px solid #e4e4e7",
    borderRadius: 8,
    padding: "28px 32px",
  },
  brand: {
    color: "#71717a",
    fontSize: 11,
    fontWeight: 600,
    letterSpacing: "0.07em",
    margin: "0 0 16px",
    textTransform: "uppercase",
  },
  h1: { color: "#18181b", fontSize: 18, fontWeight: 600, lineHeight: "26px", margin: "0 0 8px" },
  p: { color: "#3f3f46", fontSize: 14, lineHeight: "22px", margin: "0 0 16px" },
  label: { color: "#71717a", fontSize: 12, padding: "4px 12px 4px 0", verticalAlign: "top" },
  value: { color: "#18181b", fontSize: 13, padding: "4px 0" },
  button: {
    backgroundColor: "#18181b",
    borderRadius: 6,
    color: "#ffffff",
    display: "inline-block",
    fontSize: 14,
    fontWeight: 500,
    padding: "10px 16px",
    textDecoration: "none",
  },
  small: { color: "#71717a", fontSize: 12, lineHeight: "18px", margin: "16px 0 0" },
  hr: { border: "none", borderTop: "1px solid #e4e4e7", margin: "20px 0" },
} satisfies Record<string, CSSProperties>;

const SEVERITY_ACCENT = { critical: "#dc2626", high: "#ea580c", medium: "#ca8a04", low: "#71717a" };

/** Hidden inbox preview line. */
function Preheader({ text }: { text: string }) {
  return (
    <div style={{ display: "none", maxHeight: 0, overflow: "hidden", opacity: 0 }}>{text}</div>
  );
}

function Layout({ preview, children }: { preview: string; children: ReactNode }) {
  return (
    <html lang="en">
      <head>
        <meta content="text/html; charset=UTF-8" httpEquiv="Content-Type" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
      </head>
      <body style={st.body}>
        <Preheader text={preview} />
        <table role="presentation" width="100%" cellPadding={0} cellSpacing={0}>
          <tbody>
            <tr>
              <td align="center">
                <table
                  role="presentation"
                  width="100%"
                  cellPadding={0}
                  cellSpacing={0}
                  style={{ maxWidth: 560 }}
                >
                  <tbody>
                    <tr>
                      <td style={st.card}>
                        <p style={st.brand}>CloudSnip</p>
                        {children}
                      </td>
                    </tr>
                  </tbody>
                </table>
              </td>
            </tr>
          </tbody>
        </table>
      </body>
    </html>
  );
}

function ButtonLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a href={href} style={st.button} target="_blank" rel="noreferrer">
      {children}
    </a>
  );
}

const html = (el: ReactNode) => `<!DOCTYPE html>${renderToStaticMarkup(el)}`;

// ─── Notices ──────────────────────────────────────────────────────────────────

export function NoticeEmail({ notice: n }: { notice: Notice }) {
  const accent = n.severity ? SEVERITY_ACCENT[n.severity] : "#18181b";
  return (
    <Layout preview={n.summary}>
      <h1 style={{ ...st.h1, borderLeft: `3px solid ${accent}`, paddingLeft: 10 }}>{n.title}</h1>
      <p style={st.p}>{n.summary}</p>
      {n.fields.length ? (
        <table role="presentation" cellPadding={0} cellSpacing={0} style={{ marginBottom: 20 }}>
          <tbody>
            {n.fields.map((f) => (
              <tr key={f.label}>
                <td style={st.label}>{f.label}</td>
                <td style={st.value}>{f.value}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
      <ButtonLink href={n.link.url}>{noticeButton(n)}</ButtonLink>
      {n.context ? <p style={st.small}>{n.context}</p> : null}
      <hr style={st.hr} />
      <p style={{ ...st.small, margin: 0 }}>{FOOTER}</p>
    </Layout>
  );
}

const FOOTER =
  "You get this because an admin added this address to CloudSnip notifications. They can change it under Settings → Integrations.";

const noticeButton = (n: Notice) => (n.approval ? "Review and decide" : n.link.label);

const SUBJECT_PREFIX: Record<Notice["event"], string> = {
  anomaly: "",
  approval: "[Action needed] ",
  action_result: "",
  budget: "",
  test: "",
};

export function renderNoticeEmail(n: Notice, to: string): EmailMessage {
  const text = [
    n.title,
    "",
    n.summary,
    ...(n.fields.length ? ["", ...n.fields.map((f) => `${f.label}: ${f.value}`)] : []),
    "",
    `${noticeButton(n)}: ${n.link.url}`,
    ...(n.context ? ["", n.context] : []),
    "",
    "--",
    FOOTER,
  ].join("\n");
  return {
    to,
    subject: `${SUBJECT_PREFIX[n.event]}${n.title}`,
    html: html(<NoticeEmail notice={n} />),
    text,
  };
}

// ─── Invites ──────────────────────────────────────────────────────────────────

export interface InviteEmailProps {
  orgName: string;
  inviterName: string | null;
  role: string;
  acceptUrl: string;
  expiresAt: Date;
}

const article = (role: string) => (/^[aeiou]/i.test(role) ? "an" : "a");
const expiry = (d: Date) => d.toUTCString().replace(/:\d\d GMT$/, " UTC");

export function InviteEmail(p: InviteEmailProps) {
  const who = p.inviterName ?? "Someone";
  return (
    <Layout preview={`${who} invited you to ${p.orgName} on CloudSnip`}>
      <h1 style={st.h1}>Join {p.orgName} on CloudSnip</h1>
      <p style={st.p}>
        {who} invited you as {article(p.role)} {p.role}. CloudSnip finds wasted cloud spend,
        explains it and fixes it with your approval.
      </p>
      <ButtonLink href={p.acceptUrl}>Accept invite</ButtonLink>
      <p style={st.small}>
        The link works once and expires {expiry(p.expiresAt)}. If you weren't expecting this,
        ignore it.
      </p>
    </Layout>
  );
}

export function renderInviteEmail(to: string, p: InviteEmailProps): EmailMessage {
  const who = p.inviterName ?? "Someone";
  return {
    to,
    subject: `Join ${p.orgName} on CloudSnip`,
    html: html(<InviteEmail {...p} />),
    text: [
      `${who} invited you to ${p.orgName} on CloudSnip as ${article(p.role)} ${p.role}.`,
      "",
      `Accept: ${p.acceptUrl}`,
      "",
      `The link works once and expires ${expiry(p.expiresAt)}. If you weren't expecting this, ignore it.`,
    ].join("\n"),
  };
}
