# One service account per workload, each reading only its own secrets.

resource "google_service_account" "runtime" {
  for_each     = toset(["api", "worker", "ml", "web", "migrate"])
  account_id   = "${var.name}-${each.key}"
  display_name = "Tesseract ${each.key}"
  depends_on   = [google_project_service.apis]
}

locals {
  secret_access = merge([
    for sa, env in local.secret_env : {
      for secret in distinct(values(env)) : "${sa}/${secret}" => { sa = sa, secret = secret }
    }
  ]...)
}

resource "google_secret_manager_secret_iam_member" "runtime" {
  for_each  = local.secret_access
  secret_id = google_secret_manager_secret.this[each.value.secret].id
  role      = "roles/secretmanager.secretAccessor"
  member    = google_service_account.runtime[each.value.sa].member
}

resource "google_storage_bucket_iam_member" "ml_models" {
  bucket = google_storage_bucket.models.name
  role   = "roles/storage.objectAdmin"
  member = google_service_account.runtime["ml"].member
}

# CLOUD_MODE=live against GCP resources in this project.
resource "google_project_iam_member" "worker" {
  for_each = toset(var.worker_project_roles)
  project  = var.project_id
  role     = each.value
  member   = google_service_account.runtime["worker"].member
}

# ─── GitHub Actions deployer (Workload Identity Federation, no keys) ──────────

locals {
  github = var.github_repository != null
}

resource "google_iam_workload_identity_pool" "github" {
  count                     = local.github ? 1 : 0
  workload_identity_pool_id = "${var.name}-github"
  display_name              = "GitHub Actions"
  depends_on                = [google_project_service.apis]
}

resource "google_iam_workload_identity_pool_provider" "github" {
  count                              = local.github ? 1 : 0
  workload_identity_pool_id          = google_iam_workload_identity_pool.github[0].workload_identity_pool_id
  workload_identity_pool_provider_id = "github"
  display_name                       = "GitHub"

  attribute_mapping = {
    "google.subject"       = "assertion.sub"
    "attribute.repository" = "assertion.repository"
    "attribute.ref"        = "assertion.ref"
  }
  attribute_condition = "assertion.repository == '${var.github_repository}' && assertion.ref == '${var.github_deploy_ref}'"

  oidc {
    issuer_uri = "https://token.actions.githubusercontent.com"
  }
}

resource "google_service_account" "deployer" {
  count        = local.github ? 1 : 0
  account_id   = "${var.name}-deployer"
  display_name = "Tesseract GitHub deployer"
}

resource "google_service_account_iam_member" "deployer_wif" {
  count              = local.github ? 1 : 0
  service_account_id = google_service_account.deployer[0].name
  role               = "roles/iam.workloadIdentityUser"
  member             = "principalSet://iam.googleapis.com/${google_iam_workload_identity_pool.github[0].name}/attribute.repository/${var.github_repository}"
}

resource "google_artifact_registry_repository_iam_member" "deployer" {
  count      = local.github ? 1 : 0
  location   = google_artifact_registry_repository.images.location
  repository = google_artifact_registry_repository.images.name
  role       = "roles/artifactregistry.writer"
  member     = google_service_account.deployer[0].member
}

# Deploy revisions and run the migrate job.
resource "google_project_iam_member" "deployer_run" {
  count   = local.github ? 1 : 0
  project = var.project_id
  role    = "roles/run.developer"
  member  = google_service_account.deployer[0].member
}

# Deploying a revision that runs as a service account needs actAs on it.
resource "google_service_account_iam_member" "deployer_act_as" {
  for_each           = toset(local.github ? ["api", "worker", "ml", "web", "migrate"] : [])
  service_account_id = google_service_account.runtime[each.key].name
  role               = "roles/iam.serviceAccountUser"
  member             = google_service_account.deployer[0].member
}
