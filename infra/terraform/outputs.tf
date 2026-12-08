output "api_url" {
  value = local.api_url
}

output "web_url" {
  value = local.web_url
}

output "ml_url" {
  value = local.ml_url
}

output "image_registry" {
  description = "Push images here as <registry>/{api,worker,ml,web}:<tag>."
  value       = local.registry
}

output "migrate_job" {
  value = google_cloud_run_v2_job.migrate.name
}

output "models_bucket" {
  value = google_storage_bucket.models.name
}

output "cloud_sql_instance" {
  value = local.create_db ? google_sql_database_instance.main[0].connection_name : null
}

output "worker_service_account" {
  description = "Grant this account roles on other GCP projects to manage them in CLOUD_MODE=live."
  value       = google_service_account.runtime["worker"].email
}

# Repository variables for .github/workflows/deploy.yml (Settings → Secrets
# and variables → Actions → Variables). Add the VITE_OIDC_* ones yourself.
output "github_variables" {
  value = local.github ? {
    GCP_PROJECT_ID    = var.project_id
    GCP_REGION        = var.region
    GCP_WIF_PROVIDER  = google_iam_workload_identity_pool_provider.github[0].name
    GCP_DEPLOYER_SA   = google_service_account.deployer[0].email
    TESSERACT_NAME    = var.name
    TESSERACT_API_URL = local.api_url
  } : null
}
