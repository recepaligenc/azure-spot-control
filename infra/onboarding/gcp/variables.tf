variable "connection" {
  description = "Application-issued inventory trust coordinates. Review before terraform apply."
  type = object({
    project_id = string
    project_number = string
    pool_id = string
    provider_id = string
    service_account_id = string
    role_id = string
    issuer = string
    audience = string
    subject = string
    jwks_json = string
  })
  default = @@CONNECTION@@
}
