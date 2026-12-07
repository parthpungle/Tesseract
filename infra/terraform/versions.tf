terraform {
  required_version = ">= 1.6"

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = ">= 6.20, < 8.0"
    }
    random = {
      source  = "hashicorp/random"
      version = ">= 3.6, < 4.0"
    }
  }

  # Keep state in a GCS bucket (create it once, by hand):
  #   terraform init -backend-config="bucket=<state-bucket>" -backend-config="prefix=tesseract"
  backend "gcs" {}
}

provider "google" {
  project = var.project_id
  region  = var.region
}
