import { describe, expect, it, vi } from "vitest";
import {
  AwsAdapter,
  type AwsClients,
  createAdapter,
  METRIC,
  parseAwsCredentialsRef,
  type ResourceSnapshot,
} from "./index";

const SINCE = new Date("2026-06-01T10:00:00Z");
const UNTIL = new Date("2026-06-01T12:00:00Z");

type Handler = (input: Record<string, unknown>) => unknown;

/** A stand-in SDK client: dispatches `send(command)` on the command's class name. */
function fakeClient(handlers: Record<string, Handler>) {
  const calls: { command: string; input: Record<string, unknown> }[] = [];
  const send = vi.fn(
    async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
      const name = cmd.constructor.name.replace(/Command$/, "");
      calls.push({ command: name, input: cmd.input });
      const handler = handlers[name];
      if (!handler) throw new Error(`unexpected ${name}`);
      return handler(cmd.input);
    },
  );
  return { client: { send }, calls };
}

function noSuchTagSet(): never {
  throw Object.assign(new Error("The TagSet does not exist"), { name: "NoSuchTagSet" });
}

function setup(overrides: Partial<Record<keyof AwsClients, Record<string, Handler>>> = {}) {
  const ec2 = fakeClient({
    DescribeInstances: (input) =>
      input.NextToken
        ? {
            Reservations: [
              {
                Instances: [
                  {
                    InstanceId: "i-gone",
                    InstanceType: "t3.small",
                    State: { Name: "terminated" },
                  },
                ],
              },
            ],
          }
        : {
            NextToken: "page-2",
            Reservations: [
              {
                Instances: [
                  {
                    InstanceId: "i-web",
                    InstanceType: "m5.large",
                    State: { Name: "running" },
                    Placement: { AvailabilityZone: "us-east-1a" },
                    Tags: [
                      { Key: "Name", Value: "web-1" },
                      { Key: "env", Value: "production" },
                    ],
                  },
                  {
                    InstanceId: "i-batch",
                    InstanceType: "t3.medium",
                    State: { Name: "stopped" },
                    Placement: { AvailabilityZone: "us-east-1b" },
                  },
                ],
              },
            ],
          },
    DescribeVolumes: () => ({
      Volumes: [
        {
          VolumeId: "vol-data",
          Size: 100,
          VolumeType: "gp3",
          State: "in-use",
          AvailabilityZone: "us-east-1a",
          Attachments: [{ InstanceId: "i-web" }],
        },
        {
          VolumeId: "vol-orphan",
          Size: 200,
          VolumeType: "gp2",
          State: "available",
          AvailabilityZone: "us-east-1a",
          Tags: [{ Key: "env", Value: "dev" }],
        },
      ],
    }),
    DescribeSnapshots: () => ({ Snapshots: [{ SnapshotId: "snap-1", State: "completed" }] }),
    CreateSnapshot: () => ({ SnapshotId: "snap-1" }),
    DeleteVolume: () => ({}),
    StopInstances: () => ({}),
    StartInstances: () => ({}),
    CreateTags: () => ({}),
    DeleteTags: () => ({}),
    ...overrides.ec2,
  });
  const lambda = fakeClient({
    ListFunctions: () => ({
      Functions: [
        {
          FunctionName: "thumbnailer",
          FunctionArn: "arn:aws:lambda:us-east-1:123456789012:function:thumbnailer",
          Runtime: "nodejs22.x",
          MemorySize: 512,
        },
      ],
    }),
    ListTags: () => ({ Tags: { team: "media" } }),
    GetFunctionConcurrency: () => ({ ReservedConcurrentExecutions: 50 }),
    PutFunctionConcurrency: () => ({}),
    DeleteFunctionConcurrency: () => ({}),
    TagResource: () => ({}),
    UntagResource: () => ({}),
    ...overrides.lambda,
  });
  const s3 = fakeClient({
    ListBuckets: () => ({
      Buckets: [
        { Name: "assets", BucketRegion: "us-west-2" },
        { Name: "logs", BucketRegion: "us-east-1" },
      ],
    }),
    GetBucketTagging: (input) =>
      input.Bucket === "assets"
        ? {
            TagSet: [
              { Key: "env", Value: "production" },
              { Key: "aws:cloudformation:stack-name", Value: "x" },
            ],
          }
        : noSuchTagSet(),
    PutBucketTagging: () => ({}),
    DeleteBucketTagging: () => ({}),
    ...overrides.s3,
  });
  const cloudwatch = fakeClient({
    GetMetricData: (input) => {
      const queries = input.MetricDataQueries as {
        Id: string;
        MetricStat: { Metric: { MetricName: string } };
      }[];
      return {
        MetricDataResults: queries.map((q) => ({
          Id: q.Id,
          Timestamps: [new Date("2026-06-01T10:05:00Z"), new Date("2026-06-01T10:10:00Z")],
          Values: q.MetricStat.Metric.MetricName === "NetworkIn" ? [3000, 6000] : [1.5, 2.5],
        })),
      };
    },
    ...overrides.cloudwatch,
  });
  const adapter = new AwsAdapter({
    accountId: "123456789012",
    region: "us-east-1",
    clients: {
      ec2: ec2.client,
      lambda: lambda.client,
      s3: s3.client,
      cloudwatch: cloudwatch.client,
    } as unknown as AwsClients,
    waitSeconds: { instanceStop: 30, snapshot: 30 },
  });
  return { adapter, ec2, lambda, s3, cloudwatch };
}

const byId = async (adapter: AwsAdapter, id: string): Promise<ResourceSnapshot> => {
  const found = (await adapter.listResources()).find((r) => r.externalId === id);
  if (!found) throw new Error(`no ${id}`);
  return found;
};

describe("AwsAdapter inventory", () => {
  it("maps EC2, EBS, Lambda and S3 onto Tesseract resources", async () => {
    const { adapter, ec2 } = setup();
    const all = await adapter.listResources();
    expect(all.map((r) => r.externalId).sort()).toEqual(
      ["assets", "i-batch", "i-web", "logs", "thumbnailer", "vol-data", "vol-orphan"].sort(),
    );
    // Both pages read; the terminated instance on page 2 is treated as gone.
    expect(ec2.calls.filter((c) => c.command === "DescribeInstances")).toHaveLength(2);

    const web = all.find((r) => r.externalId === "i-web")!;
    expect(web).toMatchObject({
      resourceType: "compute",
      name: "web-1",
      status: "RUNNING",
      region: "us-east-1a",
      tags: { env: "production" },
      hourlyCost: 0.096,
      instanceType: "m5.large",
    });
    expect(all.find((r) => r.externalId === "i-batch")).toMatchObject({
      status: "STOPPED",
      hourlyCost: 0,
    });
    expect(all.find((r) => r.externalId === "vol-orphan")).toMatchObject({
      resourceType: "disk",
      status: "unattached",
      hourlyCost: (200 * 0.1) / 730,
      metadata: { sizeGb: 200, diskType: "gp2" },
    });
    expect(all.find((r) => r.externalId === "vol-data")!.status).toBe("attached");
    expect(all.find((r) => r.externalId === "thumbnailer")).toMatchObject({
      resourceType: "cloud_function",
      status: "active",
      tags: { team: "media" },
    });
    expect(all.find((r) => r.externalId === "assets")).toMatchObject({
      resourceType: "gcs",
      region: "us-west-2",
    });
    expect(all.find((r) => r.externalId === "logs")!.tags).toEqual({});
  });

  it("fails the whole inventory when one part fails", async () => {
    const { adapter } = setup({
      lambda: {
        ListFunctions: () => {
          throw new Error("AccessDenied");
        },
      },
    });
    await expect(adapter.listResources()).rejects.toThrow(/AWS inventory failed/);
  });
});

describe("AwsAdapter metrics", () => {
  it("reads CloudWatch for running VMs and functions", async () => {
    const { adapter, cloudwatch } = setup();
    const all = await adapter.listResources();
    const metrics = await adapter.collectMetrics(all, SINCE, UNTIL);

    const [call] = cloudwatch.calls;
    const queries = call!.input.MetricDataQueries as { MetricStat: { Metric: unknown } }[];
    // i-web: 3 VM metrics; i-batch is stopped; thumbnailer: 2 function metrics.
    expect(queries).toHaveLength(5);
    expect(call!.input).toMatchObject({ StartTime: SINCE, EndTime: UNTIL });

    const netIn = metrics.filter(
      (m) => m.externalId === "i-web" && m.metricName === METRIC.networkIn,
    );
    expect(netIn.map((m) => m.value)).toEqual([10, 20]); // sums per 5 min → bytes/s
    expect(netIn[0]!.unit).toBe("Bytes/s");
    const invocations = metrics.filter((m) => m.metricName === METRIC.invocations);
    expect(invocations.map((m) => [m.externalId, m.value])).toEqual([
      ["thumbnailer", 1.5],
      ["thumbnailer", 2.5],
    ]);
  });

  it("makes no call without metric-bearing resources", async () => {
    const { adapter, cloudwatch } = setup();
    expect(await adapter.collectMetrics([], SINCE, UNTIL)).toEqual([]);
    expect(cloudwatch.calls).toHaveLength(0);
  });
});

describe("AwsAdapter actions", () => {
  it("stops an instance, waits for it, and starts it on rollback", async () => {
    const { adapter, ec2 } = setup({
      ec2: {
        DescribeInstances: () => ({
          Reservations: [{ Instances: [{ InstanceId: "i-web", State: { Name: "stopped" } }] }],
        }),
      },
    });
    const vm: ResourceSnapshot = {
      externalId: "i-web",
      resourceType: "compute",
      name: "web-1",
      status: "RUNNING",
      region: "us-east-1a",
      tags: {},
      hourlyCost: 0.096,
      instanceType: "m5.large",
      metadata: {},
    };
    const out = await adapter.execute("stop_instance", vm, {});
    expect(out).toMatchObject({
      success: true,
      costAfterHourly: 0,
      resourcePatch: { status: "STOPPED", hourlyCost: 0 },
    });
    expect(ec2.calls.map((c) => c.command)).toEqual(["StopInstances", "DescribeInstances"]);

    const back = await adapter.rollback(
      "stop_instance",
      { ...vm, status: "STOPPED" },
      out.stateBefore,
    );
    expect(back.resourcePatch).toEqual({ status: "RUNNING", hourlyCost: 0.096 });
    expect(ec2.calls.at(-1)).toEqual({
      command: "StartInstances",
      input: { InstanceIds: ["i-web"] },
    });
  });

  it("caps Lambda reserved concurrency and restores the live previous value", async () => {
    const { adapter, lambda } = setup();
    const fn = await byId(adapter, "thumbnailer");
    const out = await adapter.execute("cap_instances", fn, { maxInstances: 5 });
    expect(out.stateBefore.maxInstanceCount).toBe(50);
    expect(lambda.calls.at(-1)).toEqual({
      command: "PutFunctionConcurrency",
      input: { FunctionName: "thumbnailer", ReservedConcurrentExecutions: 5 },
    });

    await adapter.rollback("cap_instances", fn, out.stateBefore);
    expect(lambda.calls.at(-1)!.input).toEqual({
      FunctionName: "thumbnailer",
      ReservedConcurrentExecutions: 50,
    });
  });

  it("removes the reservation on rollback when there was none", async () => {
    const { adapter, lambda } = setup({ lambda: { GetFunctionConcurrency: () => ({}) } });
    const fn = await byId(adapter, "thumbnailer");
    const out = await adapter.execute("cap_instances", fn, {});
    expect(out.stateBefore.maxInstanceCount).toBeNull();
    await adapter.rollback("cap_instances", fn, out.stateBefore);
    expect(lambda.calls.at(-1)!.command).toBe("DeleteFunctionConcurrency");
  });

  it("snapshots a volume to completion before deleting it", async () => {
    const { adapter, ec2 } = setup();
    const vol = await byId(adapter, "vol-orphan");
    ec2.calls.length = 0;
    const snap = await adapter.snapshotDisk(vol);
    expect(snap.snapshotId).toBe("snap-1");
    const out = await adapter.execute("delete_disk", vol, {});
    expect(out.resourcePatch).toEqual({ status: "DELETED", hourlyCost: 0 });
    expect(ec2.calls.map((c) => c.command)).toEqual([
      "CreateSnapshot",
      "DescribeSnapshots",
      "DeleteVolume",
    ]);
    await expect(adapter.rollback("delete_disk", vol, out.stateBefore)).rejects.toThrow(/snapshot/);
  });

  it("refuses an action on the wrong resource type before calling AWS", async () => {
    const { adapter, ec2 } = setup();
    const vol = await byId(adapter, "vol-orphan");
    ec2.calls.length = 0;
    await expect(adapter.execute("stop_instance", vol, {})).rejects.toThrow(/isn't supported/);
    expect(ec2.calls).toHaveLength(0);
  });

  it("adds only new tags to EC2 and removes only review tags on rollback", async () => {
    const { adapter, ec2 } = setup();
    const vm = {
      ...(await byId(adapter, "i-web")),
      tags: { env: "production", "aws:autoscaling:groupName": "g" },
    };
    const out = await adapter.execute("label_resource", vm, {});
    const create = ec2.calls.at(-1)!;
    expect(create.command).toBe("CreateTags");
    expect((create.input.Tags as { Key: string }[]).map((t) => t.Key).sort()).toEqual([
      "cost-intel",
      "tagged-at",
      "tagged-by",
    ]);
    await adapter.rollback("label_resource", { ...vm, ...out.resourcePatch }, out.stateBefore);
    expect(ec2.calls.at(-1)).toEqual({
      command: "DeleteTags",
      input: {
        Resources: ["i-web"],
        Tags: [{ Key: "cost-intel" }, { Key: "tagged-by" }, { Key: "tagged-at" }],
      },
    });
  });

  it("merges S3 bucket tags with the live set and never writes system tags", async () => {
    const { adapter, s3 } = setup();
    const bucket = await byId(adapter, "assets");
    await adapter.execute("label_resource", bucket, {});
    const put = s3.calls.at(-1)!;
    expect(put.command).toBe("PutBucketTagging");
    const keys = (put.input.Tagging as { TagSet: { Key: string }[] }).TagSet.map((t) => t.Key);
    expect(keys).toContain("env");
    expect(keys).toContain("cost-intel");
    expect(keys.some((k) => k.startsWith("aws:"))).toBe(false);
  });

  it("deletes a bucket's tagging when rollback leaves no tags", async () => {
    const { adapter, s3 } = setup({
      s3: { GetBucketTagging: () => ({ TagSet: [{ Key: "cost-intel", Value: "needs-review" }] }) },
    });
    const bucket = await byId(adapter, "logs");
    await adapter.rollback("label_resource", bucket, {});
    expect(s3.calls.at(-1)).toEqual({ command: "DeleteBucketTagging", input: { Bucket: "logs" } });
  });
});

describe("createAdapter for AWS", () => {
  const account = {
    provider: "aws" as const,
    externalId: "123456789012",
    defaultRegion: "eu-west-1",
    credentialsRef: null,
  };

  it("builds a live AWS adapter, demo when asked", () => {
    expect(createAdapter(account, "live")).toBeInstanceOf(AwsAdapter);
    expect(createAdapter(account, "demo").mode).toBe("demo");
  });

  it("parses a role ARN with an optional external id", () => {
    expect(parseAwsCredentialsRef(null)).toEqual({});
    expect(parseAwsCredentialsRef("arn:aws:iam::123456789012:role/Tesseract")).toEqual({
      roleArn: "arn:aws:iam::123456789012:role/Tesseract",
    });
    expect(
      parseAwsCredentialsRef("arn:aws:iam::123456789012:role/Tesseract?externalId=org-42"),
    ).toEqual({ roleArn: "arn:aws:iam::123456789012:role/Tesseract", externalId: "org-42" });
    expect(() => parseAwsCredentialsRef("projects/x/secrets/y")).toThrow(/role ARN/);
  });
});
