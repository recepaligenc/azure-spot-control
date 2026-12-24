# HashiCorp Vault — the sealed key store for this project's secrets (mirrors the ai-platform auth/orion pattern).
# File storage → data survives restarts; the vault-unsealer sidecar auto-unseals on boot. TLS is disabled on the
# INTERNAL compose network only (Vault is never published to the host; the api reaches it over the compose net).
storage "file" {
  path = "/vault/data"
}

listener "tcp" {
  address     = "0.0.0.0:8200"
  tls_disable = true # internal compose network only — Vault is not host-published
}

api_addr      = "http://vault:8200"
ui            = true
log_level     = "info"
disable_mlock = true # containerized: mlock unavailable/unneeded
