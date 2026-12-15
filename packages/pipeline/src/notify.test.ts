import {
  actionEvents,
  actions,
  type Database,
  integrations,
  notificationChannels,
  notificationDeliveries,
  organizations,
  resources,
  users,
} from "@tesseract/db";
import { createTestDb } from "@tesseract/db/testing";
import {
  type EmailMessage,
  type EmailSender,
  type NotifyServices,
  SecretBox,
  SlackClient,
} from "@tesseract/notify";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_PIPELINE_CONFIG } from "./config";
import { MemoryPublisher } from "./events";
import { InMemoryQueue } from "./queue";
import { createPipeline, pipelineClient } from "./runtime";

const KEY = Buffer.alloc(32, 3).toString("base64");

let t: Awaited<ReturnType<typeof createTestDb>>;
let db: Database;
let queue: InMemoryQueue;
let orgId: string;
let userId: string;
let slackCalls: { method: string; body: URLSearchParams; token: string | null }[];
let emails: EmailMessage[];
let failEmails: number;
let ts: number;

const fakeSlack: typeof fetch = async (url, init) => {
  const method = String(url).replace("https://slack.com/api/", "");
  const body = new URLSearchParams(String(init?.body));
  const auth = ((init?.headers ?? {}) as Record<string, string>).authorization ?? null;
  slackCalls.push({ method, body, token: auth?.replace("Bearer ", "") ?? null });
  return Response.json({ ok: true, ts: `${++ts}.0001`, channel: body.get("channel") });
};

const emailSender: EmailSender = {
  mode: "resend",
  async send(msg) {
    if (failEmails > 0) {
      failEmails--;
      throw new Error("Resend is down");
    }
    emails.push(msg);
    return { id: `em_${emails.length}` };
  },
};

function services(): NotifyServices {
  return {
    webAppUrl: "https://app.example.com",
    publicApiUrl: "https://api.example.com",
    secrets: new SecretBox(KEY),
    slack: {
      client: new SlackClient({ clientId: "id", clientSecret: "secret", fetch: fakeSlack }),
      signingSecret: "signing",
    },
    teams: null,
    email: emailSender,
  };
}

async function setup() {
  queue = new InMemoryQueue({ autoRun: false });
  const pipeline = createPipeline({
    db,
    queue,
    publisher: new MemoryPublisher(),
    config: DEFAULT_PIPELINE_CONFIG,
    notify: services(),
  });
  await pipeline.start({ runNow: false });
}

async function cycle() {
  await queue.add("tick", {}, { jobId: `tick:${Date.now()}` });
  await queue.drain();
}

async function channels() {
  const box = new SecretBox(KEY);
  const [slack] = await db
    .insert(integrations)
    .values({ orgId, kind: "slack", externalId: "T1", name: "Acme", secret: box.seal("xoxb-acme") })
    .returning();
  const [slackChannel] = await db
    .insert(notificationChannels)
    .values({
      orgId,
      kind: "slack",
      integrationId: slack!.id,
      name: "#finops",
      target: "C1",
      minSeverity: "low",
    })
    .returning();
  const [emailChannel] = await db
    .insert(notificationChannels)
    .values({
      orgId,
      kind: "email",
      name: "On-call",
      target: "oncall@example.com",
      events: ["approval", "action_result"],
      minSeverity: "low",
    })
    .returning();
  return { slackChannel: slackChannel!, emailChannel: emailChannel! };
}

const pendingAction = async (name: string) => {
  const [r] = await db.select().from(resources).where(eq(resources.name, name));
  const [a] = await db.select().from(actions).where(eq(actions.resourceId, r!.id));
  return a!;
};

const blocksOf = (call: { body: URLSearchParams }) => call.body.get("blocks") ?? "";

beforeEach(async () => {
  t = await createTestDb();
  db = t.db;
  slackCalls = [];
  emails = [];
  failEmails = 0;
  ts = 1000;
  const [org] = await db.insert(organizations).values({ name: "Acme", slug: "acme" }).returning();
  orgId = org!.id;
  const [user] = await db
    .insert(users)
    .values({ email: "ada@acme.test", name: "Ada Lovelace" })
    .returning();
  userId = user!.id;
});

afterEach(async () => {
  await queue?.close();
  await t.close();
});

describe("notifications", () => {
  it("sends approvals with buttons, then updates the same message as the action moves on", async () => {
    const { slackChannel, emailChannel } = await channels();
    await setup();
    await cycle();

    const action = await pendingAction("batch-1");
    expect(action.status).toBe("pending_approval");

    // Slack: one approval message per pending action, posted with the stored bot token.
    const posts = slackCalls.filter((c) => c.method === "chat.postMessage");
    const approval = posts.find((c) => blocksOf(c).includes(action.id));
    expect(approval?.token).toBe("xoxb-acme");
    expect(approval?.body.get("channel")).toBe("C1");
    expect(blocksOf(approval!)).toContain("tesseract_approve");
    // Anomalies go to Slack too (subscribed to everything), but not to email.
    expect(posts.some((c) => (c.body.get("text") ?? "").includes("anomaly"))).toBe(true);
    expect(emails.every((e) => e.subject.startsWith("[Action needed]"))).toBe(true);
    expect(emails.some((e) => e.text.includes(action.id))).toBe(true);

    const deliveries = await db
      .select()
      .from(notificationDeliveries)
      .where(eq(notificationDeliveries.subjectId, action.id));
    expect(deliveries.map((d) => [d.channelId, d.event, d.status]).sort()).toEqual(
      [
        [slackChannel.id, "approval", "sent"],
        [emailChannel.id, "approval", "sent"],
      ].sort(),
    );

    // Someone approves it in the web app; the API then queues execute + notify.
    await db
      .update(actions)
      .set({ status: "approved", decidedBy: userId })
      .where(eq(actions.id, action.id));
    await db.insert(actionEvents).values({
      orgId,
      actionId: action.id,
      fromStatus: "pending_approval",
      toStatus: "approved",
      actorType: "user",
      actorUserId: userId,
      note: "Batch is done",
    });
    slackCalls = [];
    emails = [];
    await pipelineClient(queue).notify(orgId, { kind: "action", actionId: action.id });
    await pipelineClient(queue).execute(orgId, action.id);
    await queue.drain();

    expect((await pendingAction("batch-1")).status).toBe("success");
    // No new Slack message: the original card is updated, ending without buttons.
    expect(slackCalls.filter((c) => c.method === "chat.postMessage")).toHaveLength(0);
    const updates = slackCalls.filter((c) => c.method === "chat.update");
    expect(updates.length).toBeGreaterThanOrEqual(2);
    const slackRef = deliveries.find((d) => d.channelId === slackChannel.id)!.externalRef;
    for (const u of updates) expect(`${u.body.get("channel")}:${u.body.get("ts")}`).toBe(slackRef);
    const last = updates.at(-1)!;
    expect(last.body.get("text")).toBe("Done: Stop instance on batch-1");
    expect(blocksOf(last)).not.toContain("tesseract_approve");
    expect(blocksOf(last)).toContain("Approved by Ada Lovelace in Tesseract");
    // Email can't be edited, so the result arrives as a new message, once.
    expect(emails.map((e) => e.subject)).toEqual(["Done: Stop instance on batch-1"]);
  });

  it("respects severity and event filters, and skips disabled channels", async () => {
    const { slackChannel, emailChannel } = await channels();
    await db
      .update(notificationChannels)
      .set({ minSeverity: "critical", events: ["anomaly"] })
      .where(eq(notificationChannels.id, slackChannel.id));
    await db
      .update(notificationChannels)
      .set({ enabled: false })
      .where(eq(notificationChannels.id, emailChannel.id));
    await setup();
    await cycle();
    expect(emails).toHaveLength(0);
    // Only critical anomalies, and no approval cards.
    const texts = slackCalls.map((c) => c.body.get("text") ?? "");
    expect(texts.every((x) => x.startsWith("Critical anomaly"))).toBe(true);
  });

  it("retries failed sends without sending twice, then records the failure", async () => {
    await channels();
    failEmails = 1;
    await setup();
    await cycle();
    const action = await pendingAction("batch-1");
    const approvals = slackCalls.filter(
      (c) => c.method === "chat.postMessage" && blocksOf(c).includes(action.id),
    );
    expect(approvals).toHaveLength(1);
    expect(emails.filter((e) => e.text.includes(action.id)).length).toBeLessThanOrEqual(1);

    // Email down for good: the last attempt records a failed delivery.
    slackCalls = [];
    failEmails = 100;
    await db.delete(notificationDeliveries).where(eq(notificationDeliveries.subjectId, action.id));
    await pipelineClient(queue).notify(orgId, { kind: "action", actionId: action.id });
    await queue.drain();
    const rows = await db
      .select()
      .from(notificationDeliveries)
      .where(and(eq(notificationDeliveries.subjectId, action.id)));
    expect(rows.find((r) => r.status === "failed")?.error).toMatch(/Resend is down/);
    expect(rows.filter((r) => r.status === "sent")).toHaveLength(1); // Slack, once
  });

  it("does nothing without notify services", async () => {
    await channels();
    queue = new InMemoryQueue({ autoRun: false });
    await createPipeline({
      db,
      queue,
      publisher: new MemoryPublisher(),
      config: DEFAULT_PIPELINE_CONFIG,
    }).start({ runNow: false });
    await cycle();
    expect(slackCalls).toHaveLength(0);
    expect(queue.history.some((h) => h.name === "notify")).toBe(false);
  });
});
