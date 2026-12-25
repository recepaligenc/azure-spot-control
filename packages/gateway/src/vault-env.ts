// VALUE import stays RELATIVE (repo convention — a bare "@idlezero/…" require would resolve to TS source at
// runtime in the container; only type imports may use the package name).
import { loadVaultSecretsIntoEnv } from '../../vault-boot/src/index';
import type { VaultBootSpec } from '@idlezero/vault-boot';

/**
 * The gateway's Vault consumer spec (design/VAULT-SENSITIVE-KEYS-PLAN.md §4, Wave V1) — its session/CSRF
 * secrets and the shared OIDC client secret come from Vault at boot; plain compose env lines are gone.
 * - CSRF_SECRET is REQUIRED (r3-1): vault-init seeds it (mirroring the legacy CSRF→SESSION fallback ONCE at
 *   seed time), so a missing field is a seeding defect that must fail loudly — never a silent runtime fallback.
 * - NO allowRootFallback: the gateway's token volume never holds root material (§2).
 * - Dev (no VAULT_ADDR) stays env-only; the loader throws when VAULT_ADDR is set but the token is missing.
 */
export const GATEWAY_VAULT_SPEC: VaultBootSpec = {
  reads: [
    // MONGO_PASSWORD (SEC-P1-006): the gateway's own database password, copied here by vault-init. OPTIONAL in the
    // spec — a deployment without a database login has none; with MONGO_USER set, a missing password stops the boot
    // in mongoAuthOptions with a clear message.
    { path: 'idlezero-gateway', required: ['SESSION_SECRET', 'CSRF_SECRET', 'GATEWAY_SESSION_KEYRING_JSON'], optional: ['MONGO_PASSWORD'] },
    { path: 'idlezero-oidc', required: ['OIDC_CLIENT_SECRET'] },
    // Wave V2: the ES256 context private key comes from Vault (vault-keys-init converged it). The exported
    // env WINS over the transitional *_KEY_FILE mount in loadConfig (explicit env > Vault > file precedence
    // lives in the loader; config.ts reads GATEWAY_CONTEXT_PRIVATE_KEY first). PEM-validated before export.
    { path: 'idlezero-gateway-context', map: { privatePem: 'GATEWAY_CONTEXT_PRIVATE_KEY' }, required: ['privatePem'], validate: { privatePem: 'pem' } },
  ],
};

export async function loadGatewaySecrets(env: NodeJS.ProcessEnv = process.env): Promise<{ loaded: string[]; source: 'vault' | 'env' }> {
  return loadVaultSecretsIntoEnv(GATEWAY_VAULT_SPEC, fetch, env);
}

/** While Vault is configured, a missing context private key must FAIL the boot — an ephemeral dev key in the
 *  vault deployment would silently break api-side context verification (plan §4; key moves to Vault in V2). */
export function assertNoEphemeralKeyWhileVaultConfigured(contextPrivateKeyPem: string | undefined, env: NodeJS.ProcessEnv = process.env): void {
  // Key-PRESENCE check, not truthiness (codex V1-B4): an empty VAULT_ADDR is a misconfiguration the loader
  // already rejects; here "configured" must mean the variable exists at all.
  if (env.VAULT_ADDR !== undefined && !contextPrivateKeyPem) {
    throw new Error(
      'gateway boot: Vault is configured but no context private key is present (GATEWAY_CONTEXT_PRIVATE_KEY[_FILE]) — refusing to mint an ephemeral dev key in a vault deployment',
    );
  }
}
