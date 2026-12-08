# ─── Project ──────────────────────────────────────────────────────────────────

variable "project_id" {
  description = "GCP project to deploy into."
  type        = string
}

variable "region" {
  description = "Region for Cloud Run, Cloud SQL, Memorystore and Artifact Registry."
  type        = string
  default     = "us-central1"
}

variable "name" {
  description = "Prefix for every resource name."
  type        = string
  default     = "tesseract"

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,20}$", var.name))
    error_message = "name: lower-case letters, digits and dashes, 2-21 characters."
  }
}

variable "environment" {
  description = "Reported to telemetry and Sentry (deployment.environment)."
  type        = string
  default     = "production"
}

# ─── Images ───────────────────────────────────────────────────────────────────

variable "image_tag" {
  description = "Tag of the api/worker/ml/web images used when a service is first created. CI deploys later tags with gcloud; Terraform ignores image changes afterwards."
  type        = string
  default     = "latest"
}

# ─── Public URLs ──────────────────────────────────────────────────────────────

variable "web_url" {
  description = "Public URL of the ops console. Default: the web service's run.app URL."
  type        = string
  default     = null
}

variable "api_url" {
  description = "Public URL of the API. Default: the api service's run.app URL."
  type        = string
  default     = null
}

# ─── Auth (the API refuses dev auth in production) ────────────────────────────

variable "auth_issuer" {
  description = "Expected `iss` of the identity provider's JWTs (WorkOS, Clerk, Auth0, …)."
  type        = string
}

variable "auth_jwks_url" {
  description = "The identity provider's JWKS URL."
  type        = string
}

variable "auth_audience" {
  description = "Expected `aud` claim, if the provider sets one."
  type        = string
  default     = null
}

# ─── Pipeline ─────────────────────────────────────────────────────────────────

variable "cloud_mode" {
  description = "demo: credential-free demo adapter. live: real GCP/AWS/Azure adapters."
  type        = string
  default     = "demo"

  validation {
    condition     = contains(["demo", "live"], var.cloud_mode)
    error_message = "cloud_mode must be demo or live."
  }
}

variable "worker_project_roles" {
  description = "Roles for the worker's service account on this project, for CLOUD_MODE=live against GCP resources here (e.g. roles/compute.instanceAdmin.v1, roles/monitoring.viewer, roles/cloudfunctions.developer, roles/storage.admin). Grant roles on other projects outside this module."
  type        = list(string)
  default     = []
}

# ─── Database ─────────────────────────────────────────────────────────────────

# Secret values below are written only to Secret Manager. They are not marked
# sensitive because their presence decides which secrets exist (for_each);
# the google provider hides secret_data in plans either way. Keep tfvars and
# the state bucket private.

variable "use_external_database" {
  description = "Use an existing Postgres (e.g. Timescale Cloud, for hypertables) instead of creating Cloud SQL. Then set external_database_url and external_database_owner_url."
  type        = bool
  default     = false
}

variable "external_database_url" {
  description = "With use_external_database: connection URL for the API and worker, as the non-owner app role. The database must be reachable from Cloud Run (public with TLS, or in this VPC)."
  type        = string
  default     = null
}

variable "external_database_owner_url" {
  description = "With use_external_database: the schema owner's connection URL, for migrations."
  type        = string
  default     = null
}

variable "app_db_role" {
  description = "Postgres role the API and worker connect as (Row-Level Security applies to it, not to the owner)."
  type        = string
  default     = "tesseract_app"
}

variable "db_tier" {
  description = "Cloud SQL machine tier."
  type        = string
  default     = "db-custom-1-3840"
}

variable "db_disk_gb" {
  description = "Initial Cloud SQL disk size; it grows automatically."
  type        = number
  default     = 20
}

variable "db_high_availability" {
  description = "Regional (failover) Cloud SQL instance."
  type        = bool
  default     = false
}

variable "db_deletion_protection" {
  description = "Refuse to destroy the Cloud SQL instance."
  type        = bool
  default     = true
}

# ─── Redis ────────────────────────────────────────────────────────────────────

variable "redis_tier" {
  description = "BASIC (single node) or STANDARD_HA."
  type        = string
  default     = "BASIC"
}

variable "redis_memory_gb" {
  type    = number
  default = 1
}

# ─── Network ──────────────────────────────────────────────────────────────────

variable "subnet_cidr" {
  description = "Subnet for Cloud Run direct VPC egress (reaches Cloud SQL and Redis on private IPs)."
  type        = string
  default     = "10.10.0.0/24"
}

# ─── Scaling ──────────────────────────────────────────────────────────────────

variable "api_min_instances" {
  type    = number
  default = 1
}

variable "api_max_instances" {
  type    = number
  default = 5
}

variable "worker_instances" {
  description = "Always-on worker replicas (jobs are idempotent; more replicas add throughput)."
  type        = number
  default     = 1
}

variable "ml_max_instances" {
  type    = number
  default = 3
}

variable "allow_unauthenticated" {
  description = "Let anyone reach the web, API and ML services (the API and ML service do their own auth). Turn off if an org policy forbids allUsers."
  type        = bool
  default     = true
}

# ─── Observability (all optional) ─────────────────────────────────────────────

variable "otel_exporter_otlp_endpoint" {
  description = "OTLP/HTTP endpoint for traces and metrics from the API, worker and ML service."
  type        = string
  default     = null
}

variable "otel_exporter_otlp_headers" {
  description = "OTEL_EXPORTER_OTLP_HEADERS, e.g. an API key header. Stored in Secret Manager."
  type        = string
  default     = null
}

variable "sentry_dsn" {
  description = "Sentry DSN for error reporting. Stored in Secret Manager."
  type        = string
  default     = null
}

# ─── Extra configuration ──────────────────────────────────────────────────────

variable "extra_env" {
  description = "Plain environment variables for the API and worker, e.g. SLACK_CLIENT_ID, TEAMS_APP_ID, EMAIL_FROM."
  type        = map(string)
  default     = {}
}

variable "extra_secrets" {
  description = "Secret environment variables for the API and worker, e.g. SLACK_CLIENT_SECRET, SLACK_SIGNING_SECRET, TEAMS_APP_PASSWORD, RESEND_API_KEY. Stored in Secret Manager."
  type        = map(string)
  default     = {}

  validation {
    condition     = alltrue([for k in keys(var.extra_secrets) : can(regex("^[A-Z][A-Z0-9_]*$", k))])
    error_message = "extra_secrets keys are environment variable names (A-Z, 0-9, _)."
  }
}

# ─── GitHub Actions deploys (optional) ────────────────────────────────────────

variable "github_repository" {
  description = "owner/name of the GitHub repository whose Actions deploy this stack via Workload Identity Federation. Null: no deployer identity."
  type        = string
  default     = null
}

variable "github_deploy_ref" {
  description = "Only workflows running on this ref may deploy."
  type        = string
  default     = "refs/heads/main"
}
