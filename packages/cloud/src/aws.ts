/**
 * Live AWS adapter: EC2 instances, EBS volumes, Lambda functions and S3
 * buckets in one account and region.
 *
 * Credentials: the default provider chain (env vars, SSO profile, ECS/EC2
 * role, web identity). With `roleArn` the adapter assumes that role in the
 * customer's account first, the usual cross-account SaaS setup.
 *
 * Resource types map onto Tesseract's: EC2 → compute, Lambda →
 * cloud_function, EBS → disk, S3 → gcs (object storage). "Max instances"
 * for Lambda is reserved concurrency. SDKs load lazily so demo mode never
 * pulls them in.
 */
import type { CloudWatchClient } from "@aws-sdk/client-cloudwatch";
import type { EC2Client, Tag } from "@aws-sdk/client-ec2";
import type { LambdaClient } from "@aws-sdk/client-lambda";
import type { S3Client } from "@aws-sdk/client-s3";
import type { ActionType } from "@tesseract/shared";
import { plannedChange, rollbackPatch } from "./changes";
import { awsInstanceHourlyCost, awsVolumeHourlyCost } from "./pricing";
import {
  type ActionOutcome,
  type ActionParams,
  type CloudAdapter,
  type CollectedMetric,
  type DiscoveredResource,
  METRIC,
  REVIEW_LABEL_KEYS,
  type ResourceSnapshot,
  type RollbackOutcome,
  type SnapshotResult,
  UnsupportedActionError,
} from "./types";
import { allInventory, mapLimit } from "./util";

export interface AwsClients {
  ec2: EC2Client;
  lambda: LambdaClient;
  s3: S3Client;
  cloudwatch: CloudWatchClient;
}

export interface AwsAdapterOptions {
  /** 12-digit AWS account id (the cloud account's external id). */
  accountId: string;
  region: string;
  /** Role to assume in the account, e.g. arn:aws:iam::123456789012:role/TesseractAccess. */
  roleArn?: string;
  /** sts:ExternalId the role's trust policy requires, if any. */
  externalId?: string;
  /** Pre-built clients (tests). */
  clients?: AwsClients;
  /** Waiter limits in seconds. */
  waitSeconds?: { instanceStop?: number; snapshot?: number };
}

type Sdk = {
  ec2: typeof import("@aws-sdk/client-ec2");
  lambda: typeof import("@aws-sdk/client-lambda");
  s3: typeof import("@aws-sdk/client-s3");
  cloudwatch: typeof import("@aws-sdk/client-cloudwatch");
};

const PERIOD_S = 300;

export function awsTags(tags: readonly Tag[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const t of tags ?? []) if (t.Key) out[t.Key] = t.Value ?? "";
  return out;
}

/** System tags (aws:*) are read-only; never send them back. */
const tagList = (tags: Record<string, string>) =>
  Object.entries(tags)
    .filter(([Key]) => !Key.startsWith("aws:"))
    .map(([Key, Value]) => ({ Key, Value }));

/** EC2 says "running", "stopped"…; Tesseract stores VM states upper-case like GCP. */
const vmStatus = (state: string | undefined) => (state ?? "unknown").toUpperCase();

function volumeStatus(state: string | undefined, attachments: number): string {
  if (attachments > 0) return "attached";
  return state === "available" ? "unattached" : (state ?? "unknown");
}

const errorName = (err: unknown) =>
  err && typeof err === "object" && "name" in err ? String(err.name) : "";

export class AwsAdapter implements CloudAdapter {
  readonly provider = "aws" as const;
  readonly mode = "live" as const;
  private sdkPromise: Promise<Sdk> | null = null;
  private clientsPromise: Promise<AwsClients> | null = null;

  constructor(private readonly opts: AwsAdapterOptions) {}

  private sdk(): Promise<Sdk> {
    this.sdkPromise ??= Promise.all([
      import("@aws-sdk/client-ec2"),
      import("@aws-sdk/client-lambda"),
      import("@aws-sdk/client-s3"),
      import("@aws-sdk/client-cloudwatch"),
    ]).then(([ec2, lambda, s3, cloudwatch]) => ({ ec2, lambda, s3, cloudwatch }));
    return this.sdkPromise;
  }

  private clients(): Promise<AwsClients> {
    if (this.opts.clients) return Promise.resolve(this.opts.clients);
    this.clientsPromise ??= (async () => {
      const sdk = await this.sdk();
      const region = this.opts.region;
      let credentials: unknown;
      if (this.opts.roleArn) {
        const { fromTemporaryCredentials } = await import("@aws-sdk/credential-providers");
        credentials = fromTemporaryCredentials({
          params: {
            RoleArn: this.opts.roleArn,
            RoleSessionName: "tesseract",
            ...(this.opts.externalId ? { ExternalId: this.opts.externalId } : {}),
          },
          clientConfig: { region },
        });
      }
      const config = { region, ...(credentials ? { credentials } : {}) } as { region: string };
      return {
        ec2: new sdk.ec2.EC2Client(config),
        lambda: new sdk.lambda.LambdaClient(config),
        // Buckets live in many regions; follow S3's redirects to each bucket's own.
        s3: new sdk.s3.S3Client({ ...config, followRegionRedirects: true }),
        cloudwatch: new sdk.cloudwatch.CloudWatchClient(config),
      };
    })();
    return this.clientsPromise;
  }

  // ─── Inventory ──────────────────────────────────────────────────────────────

  async listResources(): Promise<DiscoveredResource[]> {
    return allInventory("AWS", [
      this.listInstances(),
      this.listVolumes(),
      this.listFunctions(),
      this.listBuckets(),
    ]);
  }

  private async listInstances(): Promise<DiscoveredResource[]> {
    const [sdk, { ec2 }] = await Promise.all([this.sdk(), this.clients()]);
    const out: DiscoveredResource[] = [];
    let NextToken: string | undefined;
    do {
      const res = await ec2.send(new sdk.ec2.DescribeInstancesCommand({ NextToken }));
      for (const reservation of res.Reservations ?? []) {
        for (const i of reservation.Instances ?? []) {
          if (!i.InstanceId) continue;
          const status = vmStatus(i.State?.Name);
          // Terminated instances stay listed for about an hour; they're gone.
          if (status === "TERMINATED") continue;
          const instanceType = i.InstanceType ?? "unknown";
          const tags = awsTags(i.Tags);
          const zone = i.Placement?.AvailabilityZone ?? null;
          out.push({
            externalId: i.InstanceId,
            resourceType: "compute",
            name: tags.Name || i.InstanceId,
            status,
            region: zone ?? this.opts.region,
            tags,
            hourlyCost: status === "RUNNING" ? awsInstanceHourlyCost(instanceType) : 0,
            instanceType,
            metadata: {
              region: this.opts.region,
              zone,
              launchTime: i.LaunchTime?.toISOString(),
              platform: i.PlatformDetails,
              lifecycle: i.InstanceLifecycle ?? "on-demand",
            },
          });
        }
      }
      NextToken = res.NextToken;
    } while (NextToken);
    return out;
  }

  private async listVolumes(): Promise<DiscoveredResource[]> {
    const [sdk, { ec2 }] = await Promise.all([this.sdk(), this.clients()]);
    const out: DiscoveredResource[] = [];
    let NextToken: string | undefined;
    do {
      const res = await ec2.send(new sdk.ec2.DescribeVolumesCommand({ NextToken }));
      for (const v of res.Volumes ?? []) {
        if (!v.VolumeId || v.State === "deleted" || v.State === "deleting") continue;
        const sizeGb = v.Size ?? 0;
        const diskType = v.VolumeType ?? "gp2";
        const tags = awsTags(v.Tags);
        const attachedTo = (v.Attachments ?? []).map((a) => a.InstanceId).filter(Boolean);
        out.push({
          externalId: v.VolumeId,
          resourceType: "disk",
          name: tags.Name || v.VolumeId,
          status: volumeStatus(v.State, attachedTo.length),
          region: v.AvailabilityZone ?? this.opts.region,
          tags,
          hourlyCost: awsVolumeHourlyCost(sizeGb, diskType),
          instanceType: null,
          metadata: {
            region: this.opts.region,
            zone: v.AvailabilityZone,
            sizeGb,
            diskType,
            volumeState: v.State,
            users: attachedTo,
            encrypted: v.Encrypted,
            createTime: v.CreateTime?.toISOString(),
          },
        });
      }
      NextToken = res.NextToken;
    } while (NextToken);
    return out;
  }

  private async listFunctions(): Promise<DiscoveredResource[]> {
    const [sdk, { lambda }] = await Promise.all([this.sdk(), this.clients()]);
    const fns: { name: string; arn: string; runtime?: string; memorySize?: number }[] = [];
    let Marker: string | undefined;
    do {
      const res = await lambda.send(new sdk.lambda.ListFunctionsCommand({ Marker }));
      for (const f of res.Functions ?? []) {
        if (!f.FunctionName) continue;
        fns.push({
          name: f.FunctionName,
          arn: f.FunctionArn ?? this.functionArn(f.FunctionName),
          runtime: f.Runtime,
          memorySize: f.MemorySize,
        });
      }
      Marker = res.NextMarker;
    } while (Marker);
    // ListFunctions omits tags, and guardrails need them (env=prod, do-not-terminate).
    return mapLimit(fns, 5, async (f) => {
      const tagged = await lambda.send(new sdk.lambda.ListTagsCommand({ Resource: f.arn }));
      return {
        externalId: f.name,
        resourceType: "cloud_function" as const,
        name: f.name,
        status: "active",
        region: this.opts.region,
        tags: { ...tagged.Tags },
        hourlyCost: 0,
        instanceType: null,
        metadata: { arn: f.arn, runtime: f.runtime, memorySize: f.memorySize },
      };
    });
  }

  private async listBuckets(): Promise<DiscoveredResource[]> {
    const [sdk, { s3 }] = await Promise.all([this.sdk(), this.clients()]);
    const buckets: { name: string; region: string | null; created?: Date }[] = [];
    let ContinuationToken: string | undefined;
    do {
      const res = await s3.send(
        new sdk.s3.ListBucketsCommand({ ContinuationToken, MaxBuckets: 1000 }),
      );
      for (const b of res.Buckets ?? []) {
        if (b.Name)
          buckets.push({ name: b.Name, region: b.BucketRegion ?? null, created: b.CreationDate });
      }
      ContinuationToken = res.ContinuationToken;
    } while (ContinuationToken);
    return mapLimit(buckets, 5, async (b) => ({
      externalId: b.name,
      resourceType: "gcs" as const,
      name: b.name,
      status: "active",
      region: b.region,
      tags: await this.bucketTags(b.name),
      hourlyCost: 0,
      instanceType: null,
      metadata: { creationDate: b.created?.toISOString() },
    }));
  }

  private async bucketTags(bucket: string): Promise<Record<string, string>> {
    const [sdk, { s3 }] = await Promise.all([this.sdk(), this.clients()]);
    try {
      const res = await s3.send(new sdk.s3.GetBucketTaggingCommand({ Bucket: bucket }));
      return awsTags(res.TagSet);
    } catch (err) {
      if (errorName(err) === "NoSuchTagSet") return {};
      throw err;
    }
  }

  private functionArn(name: string) {
    return `arn:aws:lambda:${this.opts.region}:${this.opts.accountId}:function:${name}`;
  }

  // ─── Metrics ────────────────────────────────────────────────────────────────

  async collectMetrics(
    resources: DiscoveredResource[],
    since: Date,
    until: Date,
  ): Promise<CollectedMetric[]> {
    type Query = {
      externalId: string;
      namespace: string;
      dimension: string;
      metric: string;
      stat: string;
      name: string;
      unit: string;
      scale: number;
    };
    const queries: Query[] = [];
    for (const r of resources) {
      if (r.resourceType === "compute" && r.status === "RUNNING") {
        const base = { externalId: r.externalId, namespace: "AWS/EC2", dimension: "InstanceId" };
        queries.push(
          {
            ...base,
            metric: "CPUUtilization",
            stat: "Average",
            name: METRIC.cpu,
            unit: "Percent",
            scale: 1,
          },
          // Sums per period → bytes per second, like the GCP adapter's ALIGN_RATE.
          {
            ...base,
            metric: "NetworkIn",
            stat: "Sum",
            name: METRIC.networkIn,
            unit: "Bytes/s",
            scale: 1 / PERIOD_S,
          },
          {
            ...base,
            metric: "NetworkOut",
            stat: "Sum",
            name: METRIC.networkOut,
            unit: "Bytes/s",
            scale: 1 / PERIOD_S,
          },
        );
      } else if (r.resourceType === "cloud_function") {
        const base = {
          externalId: r.externalId,
          namespace: "AWS/Lambda",
          dimension: "FunctionName",
        };
        queries.push(
          {
            ...base,
            metric: "Invocations",
            stat: "Sum",
            name: METRIC.invocations,
            unit: "Count",
            scale: 1,
          },
          {
            ...base,
            metric: "Duration",
            stat: "Average",
            name: METRIC.duration,
            unit: "Milliseconds",
            scale: 1,
          },
        );
      }
    }
    if (queries.length === 0) return [];

    const [sdk, { cloudwatch }] = await Promise.all([this.sdk(), this.clients()]);
    const out: CollectedMetric[] = [];
    // GetMetricData takes at most 500 queries per request.
    for (let start = 0; start < queries.length; start += 500) {
      const batch = queries.slice(start, start + 500);
      let NextToken: string | undefined;
      do {
        const res = await cloudwatch.send(
          new sdk.cloudwatch.GetMetricDataCommand({
            StartTime: since,
            EndTime: until,
            NextToken,
            MetricDataQueries: batch.map((q, i) => ({
              Id: `q${i}`,
              ReturnData: true,
              MetricStat: {
                Metric: {
                  Namespace: q.namespace,
                  MetricName: q.metric,
                  Dimensions: [{ Name: q.dimension, Value: q.externalId }],
                },
                Period: PERIOD_S,
                Stat: q.stat,
              },
            })),
          }),
        );
        for (const result of res.MetricDataResults ?? []) {
          const q = batch[Number(result.Id?.slice(1))];
          if (!q) continue;
          const times = result.Timestamps ?? [];
          const values = result.Values ?? [];
          times.forEach((time, i) => {
            const value = values[i];
            if (value === undefined || !Number.isFinite(value)) return;
            out.push({
              externalId: q.externalId,
              time: new Date(time),
              metricName: q.name,
              value: value * q.scale,
              unit: q.unit,
            });
          });
        }
        NextToken = res.NextToken;
      } while (NextToken);
    }
    return out;
  }

  // ─── Actions ────────────────────────────────────────────────────────────────

  async snapshotDisk(r: ResourceSnapshot): Promise<SnapshotResult> {
    const [sdk, { ec2 }] = await Promise.all([this.sdk(), this.clients()]);
    const res = await ec2.send(
      new sdk.ec2.CreateSnapshotCommand({
        VolumeId: r.externalId,
        Description: `Tesseract snapshot of ${r.externalId} before deletion`,
        TagSpecifications: [
          {
            ResourceType: "snapshot",
            Tags: tagList({ "created-by": "tesseract", "source-volume": r.externalId }),
          },
        ],
      }),
    );
    if (!res.SnapshotId) throw new Error(`EC2 returned no snapshot id for ${r.externalId}`);
    // Don't delete the volume until its snapshot is complete.
    await sdk.ec2.waitUntilSnapshotCompleted(
      { client: ec2, maxWaitTime: this.opts.waitSeconds?.snapshot ?? 1800 },
      { SnapshotIds: [res.SnapshotId] },
    );
    return {
      snapshotId: res.SnapshotId,
      details: { region: this.opts.region, sourceVolume: r.externalId },
    };
  }

  async execute(
    actionType: ActionType,
    r: ResourceSnapshot,
    params: ActionParams,
  ): Promise<ActionOutcome> {
    plannedChange(actionType, r, params); // validates the resource type before any call
    const [sdk, c] = await Promise.all([this.sdk(), this.clients()]);
    let target = r;
    if (actionType === "cap_instances") {
      // Record the live limit, not a stale stored one, so rollback restores it.
      const cur = await c.lambda.send(
        new sdk.lambda.GetFunctionConcurrencyCommand({ FunctionName: r.externalId }),
      );
      const metadata = { ...r.metadata };
      if (typeof cur.ReservedConcurrentExecutions === "number")
        metadata.maxInstanceCount = cur.ReservedConcurrentExecutions;
      else delete metadata.maxInstanceCount;
      target = { ...r, metadata };
    }
    const change = plannedChange(actionType, target, params);

    switch (actionType) {
      case "stop_instance":
        await c.ec2.send(new sdk.ec2.StopInstancesCommand({ InstanceIds: [r.externalId] }));
        await sdk.ec2.waitUntilInstanceStopped(
          { client: c.ec2, maxWaitTime: this.opts.waitSeconds?.instanceStop ?? 600 },
          { InstanceIds: [r.externalId] },
        );
        break;
      case "cap_instances":
        await c.lambda.send(
          new sdk.lambda.PutFunctionConcurrencyCommand({
            FunctionName: r.externalId,
            ReservedConcurrentExecutions: Number(change.resourcePatch.metadata?.maxInstanceCount),
          }),
        );
        break;
      case "delete_disk":
        await c.ec2.send(new sdk.ec2.DeleteVolumeCommand({ VolumeId: r.externalId }));
        break;
      case "label_resource": {
        // Send only what changes: system tags (aws:*) can't be written back.
        const next = change.resourcePatch.tags ?? {};
        const added = Object.fromEntries(Object.entries(next).filter(([k, v]) => r.tags[k] !== v));
        await this.addTags(r, added);
        break;
      }
    }
    return { ...change, success: true, details: { ...change.details, region: this.opts.region } };
  }

  async rollback(
    actionType: ActionType,
    r: ResourceSnapshot,
    stateBefore: Record<string, unknown>,
  ): Promise<RollbackOutcome> {
    const { patch, message } = rollbackPatch(actionType, r, stateBefore);
    const [sdk, c] = await Promise.all([this.sdk(), this.clients()]);
    switch (actionType) {
      case "stop_instance":
        await c.ec2.send(new sdk.ec2.StartInstancesCommand({ InstanceIds: [r.externalId] }));
        break;
      case "cap_instances": {
        const prev = stateBefore.maxInstanceCount;
        if (typeof prev === "number") {
          await c.lambda.send(
            new sdk.lambda.PutFunctionConcurrencyCommand({
              FunctionName: r.externalId,
              ReservedConcurrentExecutions: prev,
            }),
          );
        } else {
          // No reservation before: remove ours (back to the unreserved pool).
          await c.lambda.send(
            new sdk.lambda.DeleteFunctionConcurrencyCommand({ FunctionName: r.externalId }),
          );
        }
        break;
      }
      case "label_resource":
        await this.removeReviewTags(r);
        break;
      case "delete_disk":
        break; // rollbackPatch already threw
    }
    return { resourcePatch: patch, message };
  }

  /** AWS tagging APIs merge, so only the tags being set are sent. */
  private async addTags(r: ResourceSnapshot, tags: Record<string, string>) {
    const [sdk, c] = await Promise.all([this.sdk(), this.clients()]);
    switch (r.resourceType) {
      case "compute":
      case "disk":
        await c.ec2.send(
          new sdk.ec2.CreateTagsCommand({ Resources: [r.externalId], Tags: tagList(tags) }),
        );
        return;
      case "cloud_function":
        await c.lambda.send(
          new sdk.lambda.TagResourceCommand({ Resource: this.arnOf(r), Tags: tags }),
        );
        return;
      case "gcs": {
        // PutBucketTagging replaces the whole set: merge with the live one.
        const current = await this.bucketTags(r.externalId);
        await c.s3.send(
          new sdk.s3.PutBucketTaggingCommand({
            Bucket: r.externalId,
            Tagging: { TagSet: tagList({ ...current, ...tags }) },
          }),
        );
        return;
      }
      default:
        throw new UnsupportedActionError("label_resource", r.resourceType);
    }
  }

  private async removeReviewTags(r: ResourceSnapshot) {
    const [sdk, c] = await Promise.all([this.sdk(), this.clients()]);
    const keys = [...REVIEW_LABEL_KEYS];
    switch (r.resourceType) {
      case "compute":
      case "disk":
        await c.ec2.send(
          new sdk.ec2.DeleteTagsCommand({
            Resources: [r.externalId],
            Tags: keys.map((Key) => ({ Key })),
          }),
        );
        return;
      case "cloud_function":
        await c.lambda.send(
          new sdk.lambda.UntagResourceCommand({ Resource: this.arnOf(r), TagKeys: keys }),
        );
        return;
      case "gcs": {
        const current = await this.bucketTags(r.externalId);
        for (const k of keys) delete current[k];
        if (Object.keys(current).length > 0) {
          await c.s3.send(
            new sdk.s3.PutBucketTaggingCommand({
              Bucket: r.externalId,
              Tagging: { TagSet: tagList(current) },
            }),
          );
        } else {
          await c.s3.send(new sdk.s3.DeleteBucketTaggingCommand({ Bucket: r.externalId }));
        }
        return;
      }
      default:
        throw new UnsupportedActionError("label_resource", r.resourceType);
    }
  }

  private arnOf(r: ResourceSnapshot): string {
    return typeof r.metadata.arn === "string" ? r.metadata.arn : this.functionArn(r.externalId);
  }
}
