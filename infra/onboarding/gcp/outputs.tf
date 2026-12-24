output "workload_provider" { value = google_iam_workload_identity_pool_provider.inventory.name }
output "service_account" { value = google_service_account.inventory.email }
