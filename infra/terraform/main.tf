data "google_project" "this" {
  project_id = var.project_id
}

resource "google_project_service" "apis" {
  for_each = toset([
    "artifactregistry.googleapis.com",
    "compute.googleapis.com",
    "iam.googleapis.com",
    "iamcredentials.googleapis.com",
    "redis.googleapis.com",
    "run.googleapis.com",
    "secretmanager.googleapis.com",
    "servicenetworking.googleapis.com",
    "sqladmin.googleapis.com",
    "sts.googleapis.com",
  ])
  service            = each.value
  disable_on_destroy = false
}

locals {
  # Cloud Run's deterministic URLs, so the API can be told its own and the web
  # app's address without a dependency cycle.
  run_app = "${data.google_project.this.number}.${var.region}.run.app"

  api_url = coalesce(var.api_url, "https://${var.name}-api-${local.run_app}")
  web_url = coalesce(var.web_url, "https://${var.name}-web-${local.run_app}")

  registry = "${var.region}-docker.pkg.dev/${var.project_id}/${google_artifact_registry_repository.images.repository_id}"
  images   = { for app in ["api", "worker", "ml", "web"] : app => "${local.registry}/${app}:${var.image_tag}" }

  # Direct VPC egress: private ranges (Cloud SQL, Redis) go through the VPC,
  # everything else straight to the internet.
  vpc_access = {
    network    = google_compute_network.vpc.id
    subnetwork = google_compute_subnetwork.run.id
  }

  # Telemetry for every backend service; all optional.
  telemetry_env = merge(
    { SENTRY_ENVIRONMENT = var.environment },
    var.otel_exporter_otlp_endpoint == null ? {} : { OTEL_EXPORTER_OTLP_ENDPOINT = var.otel_exporter_otlp_endpoint },
  )
}
