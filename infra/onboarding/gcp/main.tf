terraform {
  required_version = ">= 1.5.0"
  required_providers { google = { source = "hashicorp/google", version = "~> 6.0" } }
}
provider "google" { project = var.connection.project_id }
data "google_project" "customer" { project_id = var.connection.project_id }
resource "google_project_service" "required" {
  for_each = toset(["iam.googleapis.com", "iamcredentials.googleapis.com", "sts.googleapis.com", "cloudresourcemanager.googleapis.com", "compute.googleapis.com"])
  project = var.connection.project_id
  service = each.value
  disable_on_destroy = false
}
resource "google_iam_workload_identity_pool" "inventory" {
  project = var.connection.project_id
  workload_identity_pool_id = var.connection.pool_id
  display_name = "Application inventory"
  depends_on = [google_project_service.required]
  lifecycle {
    precondition {
      condition = tostring(data.google_project.customer.number) == var.connection.project_number
      error_message = "Project number does not match the application's selected project."
    }
  }
}
resource "google_iam_workload_identity_pool_provider" "inventory" {
  project = var.connection.project_id
  workload_identity_pool_id = google_iam_workload_identity_pool.inventory.workload_identity_pool_id
  workload_identity_pool_provider_id = var.connection.provider_id
  attribute_mapping = { "google.subject" = "assertion.sub" }
  attribute_condition = "assertion.sub == '${var.connection.subject}' && assertion.aud == '${var.connection.audience}'"
  oidc {
    issuer_uri = var.connection.issuer
    allowed_audiences = [var.connection.audience]
    jwks_json = var.connection.jwks_json
  }
}
resource "google_service_account" "inventory" {
  project = var.connection.project_id
  account_id = var.connection.service_account_id
  display_name = "Read-only application inventory"
  depends_on = [google_project_service.required]
}
resource "google_service_account_iam_member" "workload" {
  service_account_id = google_service_account.inventory.name
  role = "roles/iam.workloadIdentityUser"
  member = "principal://iam.googleapis.com/projects/${var.connection.project_number}/locations/global/workloadIdentityPools/${var.connection.pool_id}/subject/${var.connection.subject}"
  depends_on = [google_iam_workload_identity_pool_provider.inventory]
}
resource "google_project_iam_custom_role" "inventory" {
  project = var.connection.project_id
  role_id = var.connection.role_id
  title = "Application inventory"
  permissions = ["compute.instances.list", "resourcemanager.projects.get"]
}
resource "google_project_iam_member" "inventory" {
  project = var.connection.project_id
  role = google_project_iam_custom_role.inventory.name
  member = "serviceAccount:${google_service_account.inventory.email}"
}
