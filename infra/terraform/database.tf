# Cloud SQL for PostgreSQL 16, private IP only. Cloud SQL doesn't offer the
# TimescaleDB extension; the migrations detect that and keep metrics and
# cost_samples as plain tables (the worker prunes old metrics itself). For
# hypertables and continuous aggregates, point external_database_url at
# Timescale Cloud or a self-managed Timescale instead.

locals {
  create_db = !var.use_external_database
}

resource "google_sql_database_instance" "main" {
  count               = local.create_db ? 1 : 0
  name                = "${var.name}-pg"
  region              = var.region
  database_version    = "POSTGRES_16"
  deletion_protection = var.db_deletion_protection

  settings {
    tier                        = var.db_tier
    edition                     = "ENTERPRISE"
    availability_type           = var.db_high_availability ? "REGIONAL" : "ZONAL"
    disk_type                   = "PD_SSD"
    disk_size                   = var.db_disk_gb
    disk_autoresize             = true
    deletion_protection_enabled = var.db_deletion_protection

    ip_configuration {
      ipv4_enabled    = false
      private_network = google_compute_network.vpc.id
      ssl_mode        = "ENCRYPTED_ONLY"
    }

    backup_configuration {
      enabled                        = true
      point_in_time_recovery_enabled = true
      start_time                     = "03:00"
      transaction_log_retention_days = 7
      backup_retention_settings {
        retained_backups = 14
      }
    }

    insights_config {
      query_insights_enabled = true
    }
  }

  depends_on = [google_service_networking_connection.private_services]
}

resource "google_sql_database" "tesseract" {
  count    = local.create_db ? 1 : 0
  name     = "tesseract"
  instance = google_sql_database_instance.main[0].name
}

# Owns the schema; used only by the migrate job.
resource "random_password" "db_owner" {
  count   = local.create_db ? 1 : 0
  length  = 32
  special = false
}

resource "google_sql_user" "owner" {
  count    = local.create_db ? 1 : 0
  name     = "tesseract_owner"
  instance = google_sql_database_instance.main[0].name
  password = random_password.db_owner[0].result
  # It owns the tables: Cloud SQL can't drop it while they exist.
  deletion_policy = "ABANDON"
}

# The API and worker connect as this non-owner role, so Row-Level Security
# applies. The migrate job grants it table access after each migration.
resource "random_password" "db_app" {
  count   = local.create_db ? 1 : 0
  length  = 32
  special = false
}

resource "google_sql_user" "app" {
  count           = local.create_db ? 1 : 0
  name            = var.app_db_role
  instance        = google_sql_database_instance.main[0].name
  password        = random_password.db_app[0].result
  deletion_policy = "ABANDON"
}

locals {
  # sslmode=require: encrypted, without verifying Cloud SQL's private CA
  # (traffic stays inside the VPC).
  db_host = local.create_db ? google_sql_database_instance.main[0].private_ip_address : null

  database_url = local.create_db ? format(
    "postgresql://%s:%s@%s:5432/tesseract?sslmode=require",
    google_sql_user.app[0].name, random_password.db_app[0].result, local.db_host,
  ) : var.external_database_url

  database_owner_url = local.create_db ? format(
    "postgresql://%s:%s@%s:5432/tesseract?sslmode=require",
    google_sql_user.owner[0].name, random_password.db_owner[0].result, local.db_host,
  ) : var.external_database_owner_url
}
