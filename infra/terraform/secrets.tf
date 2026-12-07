# Every secret the services read, in Secret Manager. Cloud Run mounts them
# as environment variables (version "latest", read when an instance starts:
# redeploy to pick up a rotation).

resource "random_password" "ml_service_token" {
  length  = 48
  special = false
}

# 32 random bytes, base64: signs ML model files.
resource "random_bytes" "model_store_key" {
  length = 32
}

# 32 random bytes, base64: encrypts Slack tokens, signs OAuth state.
resource "random_bytes" "secrets_key" {
  length = 32
}

locals {
  # Secret name (without the prefix) => value. Built from plain conditions so
  # the set of names is known at plan time.
  extra_secret_ids = { for env_name in keys(var.extra_secrets) : env_name => "extra-${lower(replace(env_name, "_", "-"))}" }

  secret_ids = toset(concat(
    ["database-url", "database-owner-url", "redis-url", "ml-service-token", "model-store-key", "secrets-key"],
    var.sentry_dsn == null ? [] : ["sentry-dsn"],
    var.otel_exporter_otlp_headers == null ? [] : ["otlp-headers"],
    values(local.extra_secret_ids),
  ))

  secret_values = merge(
    {
      "database-url"       = local.database_url
      "database-owner-url" = local.database_owner_url
      "redis-url"          = local.redis_url
      "ml-service-token"   = random_password.ml_service_token.result
      "model-store-key"    = random_bytes.model_store_key.base64
      "secrets-key"        = random_bytes.secrets_key.base64
      "sentry-dsn"         = var.sentry_dsn
      "otlp-headers"       = var.otel_exporter_otlp_headers
    },
    { for env_name, id in local.extra_secret_ids : id => var.extra_secrets[env_name] },
  )

  # Environment variable => secret, per service.
  observability_secret_env = merge(
    var.sentry_dsn == null ? {} : { SENTRY_DSN = "sentry-dsn" },
    var.otel_exporter_otlp_headers == null ? {} : { OTEL_EXPORTER_OTLP_HEADERS = "otlp-headers" },
  )
  backend_secret_env = merge(
    {
      DATABASE_URL     = "database-url"
      REDIS_URL        = "redis-url"
      ML_SERVICE_TOKEN = "ml-service-token"
      SECRETS_KEY      = "secrets-key"
    },
    local.observability_secret_env,
    local.extra_secret_ids,
  )
  secret_env = {
    api    = local.backend_secret_env
    worker = local.backend_secret_env
    ml     = merge(
      { ML_SERVICE_TOKEN = "ml-service-token", MODEL_STORE_KEY = "model-store-key" },
      local.observability_secret_env,
    )
    migrate = { DATABASE_URL = "database-owner-url" }
  }
}

resource "google_secret_manager_secret" "this" {
  for_each  = local.secret_ids
  secret_id = "${var.name}-${each.key}"

  replication {
    auto {}
  }

  depends_on = [google_project_service.apis]
}

resource "google_secret_manager_secret_version" "this" {
  for_each    = local.secret_ids
  secret      = google_secret_manager_secret.this[each.key].id
  secret_data = local.secret_values[each.key]

  lifecycle {
    precondition {
      condition     = local.secret_values[each.key] != null && local.secret_values[each.key] != ""
      error_message = "Secret ${each.key} has no value. With use_external_database, set external_database_url and external_database_owner_url."
    }
  }
}
