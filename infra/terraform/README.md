# Tesseract on Google Cloud (Terraform)

One `terraform apply` creates the whole stack in a GCP project:

| Piece | What |
| --- | --- |
| `tesseract-api` | Cloud Run service: Fastify API + Socket.IO (session affinity, 60-minute request timeout). `AUTH_MODE=oidc`, `WORKER_MODE=external` |
| `tesseract-worker` | Cloud Run service: the BullMQ worker. Always-on CPU, fixed instance count, internal ingress; answers `/health` on `$PORT` |
| `tesseract-ml` | Cloud Run service: the FastAPI ML service, models in a GCS bucket, JSON logs |
| `tesseract-web` | Cloud Run service: the ops console (static build on nginx) |
| `tesseract-migrate` | Cloud Run job: Drizzle migrations as the schema owner, then table grants for the app role (`packages/db/scripts/grant-app-role.ts`) |
| Cloud SQL | PostgreSQL 16, private IP only, TLS required, PITR backups. Skipped with `use_external_database` |
| Memorystore | Redis 7.2, private IP, AUTH, `maxmemory-policy=noeviction` (BullMQ needs it) |
| Secret Manager | Database URLs, Redis URL, ML token, model-signing key, `SECRETS_KEY`, optional Sentry DSN / OTLP headers / your extra secrets. Each service account reads only its own |
| Artifact Registry | Docker repository for the four images |
| VPC | Subnet for Cloud Run direct VPC egress, Private Service Access range for Cloud SQL and Redis |
| GitHub deployer | Optional: Workload Identity Federation pool + a deployer service account for `.github/workflows/deploy.yml` (no keys) |

The Cloud Run URLs are known in advance (`https://<name>-<project-number>.<region>.run.app`), so the API gets its own public URL and the web app's origin without a second apply. Set `api_url` / `web_url` when you map custom domains.

**TimescaleDB:** Cloud SQL doesn't offer the extension. The migrations detect that and keep `metrics` and `cost_samples` as plain tables. For hypertables, retention policies and continuous aggregates, use Timescale Cloud (or your own Timescale) via `use_external_database`. It must be reachable from Cloud Run over the internet with TLS, since the Terraform VPC peers only with Google services.

## Prerequisites

- Terraform ≥ 1.6, `gcloud`, Docker
- A GCP project with billing, and a GCS bucket for Terraform state
- Your identity provider's issuer and JWKS URL (the API refuses dev auth in production)

## First deploy

Cloud Run needs images to exist before it can create a service, so the first run is in three steps.

```powershell
cd infra/terraform
copy terraform.tfvars.example terraform.tfvars   # then edit it
terraform init -backend-config="bucket=<state-bucket>" -backend-config="prefix=tesseract"

# 1. The image repository (and the GitHub deployer, if configured).
terraform apply -target="google_artifact_registry_repository.images" -target="google_project_service.apis"
```

2. Build and push the four images, tagged `latest` (or set `image_tag`). From the repository root, with `REG` set to the `image_registry` output, which is `<region>-docker.pkg.dev/<project>/tesseract`:

```powershell
gcloud auth configure-docker <region>-docker.pkg.dev
docker build -f docker/node.Dockerfile --build-arg APP=api -t $REG/api:latest .
docker build -f docker/node.Dockerfile --build-arg APP=worker --build-arg ENTRY=src/main.ts -t $REG/worker:latest .
docker build -t $REG/ml:latest services/ml
docker build -f docker/web.Dockerfile --build-arg VITE_API_URL=https://tesseract-api-<project-number>.<region>.run.app --build-arg VITE_OIDC_AUTHORITY=... --build-arg VITE_OIDC_CLIENT_ID=... -t $REG/web:latest .
docker push $REG/api:latest   # and worker, ml, web
```

3. Everything else, then the migrations:

```powershell
terraform apply
gcloud run jobs execute tesseract-migrate --region <region> --wait
```

The API answers 5xx on database routes until the migrate job has run once.

## Later deploys

Terraform owns configuration (environment, secrets, scaling) and ignores image changes. New code ships through `.github/workflows/deploy.yml`: it builds SHA-tagged images, runs the migrate job, then rolls each service to the new image. Set `github_repository` and copy the `github_variables` output into the repository's Actions variables, along with `VITE_OIDC_AUTHORITY`, `VITE_OIDC_CLIENT_ID` and optionally `VITE_OIDC_AUDIENCE`.

Secrets are read when an instance starts. After changing one (e.g. a new `extra_secrets` value), deploy again or run `gcloud run services update <service> --region <region>` to start fresh instances.

## Live cloud accounts

With `cloud_mode = "live"` the worker uses real adapters for each connected account:

- **GCP:** the worker's service account (`worker_service_account` output) needs roles on each managed project: `roles/compute.instanceAdmin.v1`, `roles/monitoring.viewer`, `roles/cloudfunctions.developer`, `roles/storage.admin`. `worker_project_roles` grants them on this project.
- **AWS:** each account's `credentials_ref` is an IAM role ARN the worker assumes. On Cloud Run there are no ambient AWS credentials: put base credentials for a user allowed to `sts:AssumeRole` into `extra_secrets` (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`), or set up AWS IAM Roles Anywhere / web identity federation from GCP. See `packages/cloud/README.md`.
- **Azure:** `DefaultAzureCredential`. Add a service principal via `extra_secrets` (`AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`) and `extra_env` (`AZURE_TENANT_ID`), with Reader, Virtual Machine Contributor, Website Contributor, Disk Snapshot Contributor and Tag Contributor on the subscription.

## Observability

Set `otel_exporter_otlp_endpoint` (and `otel_exporter_otlp_headers` for an API key) to send traces and metrics from the API, worker and ML service to any OTLP/HTTP backend: Grafana Cloud, Honeycomb, Datadog, or an OpenTelemetry Collector. Set `sentry_dsn` for error reports. Logs are JSON on stdout and land in Cloud Logging with `trace_id` fields.

## Notes

- `db_deletion_protection` defaults to on. Turn it off (and apply) before `terraform destroy`.
- The database users are abandoned on destroy because the owner owns the tables.
- Redis runs without in-transit TLS: ioredis would need Memorystore's CA, and the traffic stays in the VPC. The database connection uses TLS (`sslmode=require`) without verifying Cloud SQL's private CA.
- If an organization policy forbids `allUsers`, set `allow_unauthenticated = false`. The web app and API then need a load balancer with IAP or similar in front, and the API and worker can no longer reach the ML service without ID tokens.
