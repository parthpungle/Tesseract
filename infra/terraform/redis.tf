# Memorystore for Redis: the BullMQ queue and Socket.IO fan-out between API
# instances. Private IP via Private Service Access, AUTH on. In-transit
# encryption is off: ioredis would need Memorystore's CA, and the traffic
# never leaves the VPC.
resource "google_redis_instance" "main" {
  name               = var.name
  region             = var.region
  tier               = var.redis_tier
  memory_size_gb     = var.redis_memory_gb
  redis_version      = "REDIS_7_2"
  connect_mode       = "PRIVATE_SERVICE_ACCESS"
  authorized_network = google_compute_network.vpc.id
  auth_enabled       = true

  redis_configs = {
    # BullMQ requires it: evicted keys would silently lose jobs.
    "maxmemory-policy" = "noeviction"
  }

  depends_on = [google_service_networking_connection.private_services]
}

locals {
  redis_url = format(
    "redis://:%s@%s:%d",
    google_redis_instance.main.auth_string, google_redis_instance.main.host, google_redis_instance.main.port,
  )
}
