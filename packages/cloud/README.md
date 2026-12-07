# @tesseract/cloud

Cloud provider adapters behind one interface (`CloudAdapter` in `src/types.ts`): inventory, metrics, the remediation actions the guardrails plan (stop, cap, snapshot + delete, label) and their rollbacks. The pipeline picks one per cloud account with `createAdapter(account, mode)`.

| Adapter | Resources (`resource_type`) | Metrics | Actions |
| --- | --- | --- | --- |
| `DemoAdapter` | a seeded fleet per account | synthetic | all, on Tesseract's own records only |
| `GcpAdapter` | Compute Engine VMs (`compute`), persistent disks (`disk`), Cloud Functions gen 2 (`cloud_function`), Cloud Storage buckets (`gcs`) | Cloud Monitoring | stop/start VM, cap function max instances, snapshot + delete disk, labels |
| `AwsAdapter` | EC2 instances, EBS volumes, Lambda functions, S3 buckets | CloudWatch (`GetMetricData`) | stop/start instance, reserved concurrency as the cap, snapshot + delete volume, tags |
| `AzureAdapter` | virtual machines, managed disks, function apps, storage accounts | Azure Monitor | deallocate/start VM, `functionAppScaleLimit` as the cap, incremental snapshot + delete disk, tags |

With `CLOUD_MODE=demo` (the default) every account uses the demo adapter. With `live`, accounts whose `credentials_ref` is `demo` still do; the others use their provider's adapter. Costs are list-price estimates from `src/pricing.ts` (on-demand hourly rates, per-GB disk rates), not billing data.

Rollback state is captured from the live resource before each action (for example the Lambda function's previous reserved concurrency, or the function app's previous scale limit), so a rollback restores what was there, not a default.

## Credentials

Adapters use each SDK's standard credential chain in the worker (or the API in embedded mode). Nothing is stored in the database except `credentials_ref`.

### GCP

`external_id` is the project id. Application Default Credentials: `gcloud auth application-default login` locally, the service account on Cloud Run. `credentials_ref` is ignored.

Roles on each managed project: `roles/compute.instanceAdmin.v1`, `roles/monitoring.viewer`, `roles/cloudfunctions.developer`, `roles/storage.admin` (bucket labels).

### AWS

`external_id` is the 12-digit account id; `default_region` the region to manage (default `us-east-1`; S3 buckets are listed in every region). `credentials_ref` is an IAM role to assume, optionally with the external id its trust policy requires:

```
arn:aws:iam::123456789012:role/TesseractAccess?externalId=abc123
```

The worker assumes it with its own credentials from the default chain (`AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY`, `AWS_PROFILE`, web identity, instance role). Empty `credentials_ref`: the worker's credentials are used directly.

The role needs:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": [
        "ec2:DescribeInstances", "ec2:DescribeVolumes", "ec2:DescribeSnapshots",
        "ec2:StopInstances", "ec2:StartInstances",
        "ec2:CreateSnapshot", "ec2:DeleteVolume", "ec2:CreateTags", "ec2:DeleteTags",
        "lambda:ListFunctions", "lambda:ListTags", "lambda:TagResource", "lambda:UntagResource",
        "lambda:GetFunctionConcurrency", "lambda:PutFunctionConcurrency", "lambda:DeleteFunctionConcurrency",
        "s3:ListAllMyBuckets", "s3:GetBucketTagging", "s3:PutBucketTagging",
        "cloudwatch:GetMetricData"
      ],
      "Resource": "*"
    }
  ]
}
```

(`s3:PutBucketTagging` also covers removing a bucket's tags.) Narrow `Resource` or add conditions (for example on tags) as your policy requires.

### Azure

`external_id` is the subscription id. `credentials_ref` is the tenant id to authenticate against (empty: the credential's own tenant). Authentication is `DefaultAzureCredential`: a service principal through `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`, `AZURE_TENANT_ID`, workload identity, managed identity or `az login`.

Roles on the subscription (or the resource groups to manage): Reader, Monitoring Reader, Virtual Machine Contributor (deallocate/start, disk delete), Website Contributor (function app scale limit), Disk Snapshot Contributor, Tag Contributor.

## Tests

`pnpm --filter @tesseract/cloud test`: the demo adapter end to end, and the AWS and Azure adapters against fake SDK clients (`src/aws.test.ts`, `src/azure.test.ts`) covering inventory mapping, metric batching, every action, rollback and failure paths. None of the live adapters has run against a real account yet.
