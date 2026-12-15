# Cloud Run services and the migrate job.
#
# Terraform creates each service with images tagged var.image_tag and then
# ignores image changes: the deploy workflow ships new images with gcloud.
# Configuration (env, scaling, secrets) stays in Terraform.

locals {
  ml_url = google_cloud_run_v2_service.ml.uri

  backend_env = merge(
    {
      NODE_ENV       = "production"
      CLOUD_MODE     = var.cloud_mode
      ML_SERVICE_URL = local.ml_url
      WEB_APP_URL    = local.web_url
      PUBLIC_API_URL = local.api_url
    },
    local.telemetry_env,
    var.extra_env,
  )

  # The API only enqueues; jobs run in the worker service (WORKER_MODE=external).
  api_env = merge(
    local.backend_env,
    {
      AUTH_MODE     = "oidc"
      AUTH_ISSUER   = var.auth_issuer
      AUTH_JWKS_URL = var.auth_jwks_url
      CORS_ORIGINS  = local.web_url
      WORKER_MODE   = "external"
    },
    var.auth_audience == null ? {} : { AUTH_AUDIENCE = var.auth_audience },
  )

  ml_env = merge(
    local.telemetry_env,
    {
      ENVIRONMENT     = "production"
      MODEL_STORE_URL = "gs://${google_storage_bucket.models.name}/models"
      LOG_FORMAT      = "json"
    },
  )

  plain_env = {
    api    = local.api_env
    worker = local.backend_env
    ml     = local.ml_env
  }
}

resource "google_cloud_run_v2_service" "ml" {
  name                = "${var.name}-ml"
  location            = var.region
  ingress             = "INGRESS_TRAFFIC_ALL"
  deletion_protection = false

  template {
    service_account = google_service_account.runtime["ml"].email

    scaling {
      min_instance_count = 0
      max_instance_count = var.ml_max_instances
    }

    containers {
      image = local.images.ml
      ports {
        container_port = 8080
      }
      resources {
        limits = { cpu = "1", memory = "2Gi" }
      }
      startup_probe {
        http_get {
          path = "/health"
        }
        period_seconds    = 5
        failure_threshold = 24
      }

      dynamic "env" {
        # Not local.plain_env.ml: that map also holds api_env, which needs this
        # service's URL, so Terraform would see a cycle.
        for_each = local.ml_env
        content {
          name  = env.key
          value = env.value
        }
      }
      dynamic "env" {
        for_each = local.secret_env.ml
        content {
          name = env.key
          value_source {
            secret_key_ref {
              secret  = google_secret_manager_secret.this[env.value].secret_id
              version = "latest"
            }
          }
        }
      }
    }
  }

  lifecycle {
    ignore_changes = [template[0].containers[0].image, client, client_version]
  }

  depends_on = [google_secret_manager_secret_iam_member.runtime, google_secret_manager_secret_version.this]
}

resource "google_cloud_run_v2_service" "api" {
  name                = "${var.name}-api"
  location            = var.region
  ingress             = "INGRESS_TRAFFIC_ALL"
  deletion_protection = false

  template {
    service_account = google_service_account.runtime["api"].email
    # Socket.IO: keep a client on one instance; long-lived connections.
    session_affinity = true
    timeout          = "3600s"

    scaling {
      min_instance_count = var.api_min_instances
      max_instance_count = var.api_max_instances
    }

    vpc_access {
      network_interfaces {
        network    = local.vpc_access.network
        subnetwork = local.vpc_access.subnetwork
      }
      egress = "PRIVATE_RANGES_ONLY"
    }

    containers {
      image = local.images.api
      ports {
        container_port = 8080
      }
      resources {
        limits = { cpu = "1", memory = "1Gi" }
      }
      startup_probe {
        http_get {
          path = "/health"
        }
        period_seconds    = 5
        failure_threshold = 24
      }

      dynamic "env" {
        for_each = local.plain_env.api
        content {
          name  = env.key
          value = env.value
        }
      }
      dynamic "env" {
        for_each = local.secret_env.api
        content {
          name = env.key
          value_source {
            secret_key_ref {
              secret  = google_secret_manager_secret.this[env.value].secret_id
              version = "latest"
            }
          }
        }
      }
    }
  }

  lifecycle {
    ignore_changes = [template[0].containers[0].image, client, client_version]
  }

  depends_on = [google_secret_manager_secret_iam_member.runtime, google_secret_manager_secret_version.this]
}

# The worker consumes the BullMQ queue. Always-on CPU and a fixed instance
# count: it isn't request-driven. It answers /health on $PORT for Cloud Run.
resource "google_cloud_run_v2_service" "worker" {
  name                = "${var.name}-worker"
  location            = var.region
  ingress             = "INGRESS_TRAFFIC_INTERNAL_ONLY"
  deletion_protection = false

  template {
    service_account = google_service_account.runtime["worker"].email

    scaling {
      min_instance_count = var.worker_instances
      max_instance_count = var.worker_instances
    }

    vpc_access {
      network_interfaces {
        network    = local.vpc_access.network
        subnetwork = local.vpc_access.subnetwork
      }
      egress = "PRIVATE_RANGES_ONLY"
    }

    containers {
      image = local.images.worker
      ports {
        container_port = 8080
      }
      resources {
        limits   = { cpu = "1", memory = "1Gi" }
        cpu_idle = false
      }
      startup_probe {
        http_get {
          path = "/health"
        }
        period_seconds    = 5
        failure_threshold = 24
      }

      dynamic "env" {
        for_each = local.plain_env.worker
        content {
          name  = env.key
          value = env.value
        }
      }
      dynamic "env" {
        for_each = local.secret_env.worker
        content {
          name = env.key
          value_source {
            secret_key_ref {
              secret  = google_secret_manager_secret.this[env.value].secret_id
              version = "latest"
            }
          }
        }
      }
    }
  }

  lifecycle {
    ignore_changes = [template[0].containers[0].image, client, client_version]
  }

  depends_on = [google_secret_manager_secret_iam_member.runtime, google_secret_manager_secret_version.this]
}

# Ops console: static files. VITE_* settings are compiled into the image.
resource "google_cloud_run_v2_service" "web" {
  name                = "${var.name}-web"
  location            = var.region
  ingress             = "INGRESS_TRAFFIC_ALL"
  deletion_protection = false

  template {
    # Its own account with no roles, rather than the default compute one.
    service_account = google_service_account.runtime["web"].email

    scaling {
      min_instance_count = 0
      max_instance_count = 3
    }

    containers {
      image = local.images.web
      ports {
        container_port = 8080
      }
      resources {
        limits = { cpu = "1", memory = "256Mi" }
      }
    }
  }

  lifecycle {
    ignore_changes = [template[0].containers[0].image, client, client_version]
  }

  depends_on = [google_project_service.apis]
}

# The API and ML service do their own auth (OIDC/API keys, bearer token), so
# Cloud Run lets anyone reach them.
resource "google_cloud_run_v2_service_iam_member" "public" {
  for_each = var.allow_unauthenticated ? {
    api = google_cloud_run_v2_service.api.name
    ml  = google_cloud_run_v2_service.ml.name
    web = google_cloud_run_v2_service.web.name
  } : {}
  location = var.region
  name     = each.value
  role     = "roles/run.invoker"
  member   = "allUsers"
}

# Database migrations, then table grants for the app role. Runs the API image
# (it contains packages/db). The deploy workflow executes it before rolling
# out new revisions:
#   gcloud run jobs execute <name>-migrate --region <region> --wait
resource "google_cloud_run_v2_job" "migrate" {
  name                = "${var.name}-migrate"
  location            = var.region
  deletion_protection = false

  template {
    task_count = 1
    template {
      service_account = google_service_account.runtime["migrate"].email
      max_retries     = 0
      timeout         = "900s"

      vpc_access {
        network_interfaces {
          network    = local.vpc_access.network
          subnetwork = local.vpc_access.subnetwork
        }
        egress = "PRIVATE_RANGES_ONLY"
      }

      containers {
        image   = local.images.api
        command = ["sh", "-c"]
        args    = ["cd /app/packages/db && /app/apps/api/node_modules/.bin/tsx scripts/migrate.ts && /app/apps/api/node_modules/.bin/tsx scripts/grant-app-role.ts"]

        env {
          name  = "APP_DB_ROLE"
          value = var.app_db_role
        }
        env {
          name = "DATABASE_URL"
          value_source {
            secret_key_ref {
              secret  = google_secret_manager_secret.this["database-owner-url"].secret_id
              version = "latest"
            }
          }
        }
      }
    }
  }

  lifecycle {
    ignore_changes = [template[0].template[0].containers[0].image, client, client_version]
  }

  depends_on = [google_secret_manager_secret_iam_member.runtime, google_secret_manager_secret_version.this]
}
