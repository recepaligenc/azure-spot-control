// VALUE import stays RELATIVE (repo convention — see vault-token.ts note).
import { loadVaultSecretsIntoEnv as sharedLoad } from '../../../vault-boot/src/index';

/**
 * Boot-time secret loader — now a CONSUMER SPEC over the SHARED @idlezero/vault-boot engine (§1.4 one engine —
 * extracted 2026-07-19, design/VAULT-SENSITIVE-KEYS-PLAN.md §4). Pulls the api's platform secrets from Vault
 * (KV-v2 `secret/idlezero-api`) into `process.env` BEFORE the app reads them (validateEnv, app.setup, ConfigModule).
 *
 * Semantics (aligned across api + gateway in the same wave):
 * - "Configured" = VAULT_ADDR is set. No VAULT_ADDR → env-only dev no-op.
 * - VAULT_ADDR set but no resolvable token → THROWS (previously fell back to env — tightened per plan §4).
 * - Explicit env always wins over the Vault value; all five platform fields are REQUIRED once configured
 *   (they are always seeded together by vault-init).
 * - FAIL-CLOSED on unreachable/sealed/missing; ONE AppRole re-login self-heal on 403.
 */
export async function loadVaultSecretsIntoEnv(
  fetchImpl: typeof fetch = fetch,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ loaded: string[]; source: 'vault' | 'env' }> {
  return sharedLoad(
    {
      reads: [
        {
          path: 'idlezero-api',
          required: ['SESSION_SECRET', 'CSRF_SECRET', 'COOKIE_SECRET', 'SECRETS_KEY', 'ADMIN_PASSWORD',
            // The Microsoft client secret is required only when the Microsoft connection is on AND a client id is
            // configured (PRD-P3-006, owner decision MS-SECRET=OPTIONAL): an installation that never registered a
            // Microsoft application must be able to start. The client id is tested exactly as every run-time reader
            // tests it (plain non-empty, NOT trimmed: azure-interactive-connect.service.ts `config()`, oidc.service.ts
            // `start()`, entra-obo-exchange.ts), so no value is "not configured" here and "configured" there. With no
            // client id each of those readers refuses before any redirect or token call.
            ...(env.AZURE_INTERACTIVE_ENABLED === 'true' && env.AUTH_SSO_CLIENT_ID
              ? ['AUTH_SSO_CLIENT_SECRET'] : [])],
          // Billing is OPTIONAL: the api boots without Stripe (StripeService degrades to 503 on billing
          // routes), so these must never be required — but when seeded they MUST be exported (owner
          // authorization 2026-07-19, process/collisions.md hand-off resolution: stripe lane applies).
          optional: [
            // SEC-P1-006: the api's own database password, copied here by vault-init (step 7f). Optional in the spec — a
            // deployment without a database login has none; the login name is in the program
            // (mongo/api-login.ts), and without a password no login is attempted.
            'MONGO_PASSWORD',
            'AUTH_SSO_CLIENT_SECRET',
            'EXPRESS_CLIENT_SECRET',
            // PLAT-P2-015: the service credential the api presents to the C# AWS adapter (seeded by vault-init [7d/8]).
            // Optional: absent, every adapter call answers aws-adapter-unavailable and the TypeScript path is unaffected.
            'AWS_ADAPTER_SERVICE_CREDENTIAL',
            // UI-P1-003 W8 / ASSIST-L-001: the platform-held key for the Claude assistant provider. Optional: absent, the
            // assistant stays on the stub; `ASSISTANT_PROVIDER=claude` without it stops the api at boot (assistant-stub.provider.ts).
            'ASSISTANT_ANTHROPIC_API_KEY',
            // ASSIST-F-004: the shared value the api presents to the personal Claude bridge (seeded by vault-init 7e).
            'ASSISTANT_BRIDGE_TOKEN',
            'GCP_WIF_SIGNING_KEY_PEM',
            'GCP_WIF_SIGNING_KEYRING_JSON',
            'STRIPE_SECRET_KEY',
            'STRIPE_WEBHOOK_SECRET',
            'STRIPE_PRICE_STANDARD',
            'STRIPE_PRICE_PROFESSIONAL',
            'STRIPE_PRICE_ENTERPRISE',
            'STRIPE_PRICE_STANDARD_YEARLY',
            'STRIPE_PRICE_PROFESSIONAL_YEARLY',
            'STRIPE_PRICE_ENTERPRISE_YEARLY',
          ],
        },
        // Wave V2: the gateway-context PUBLIC key (verification half) — Vault beats the transitional
        // *_KEY_FILE mount because GatewayContextService reads the env PEM first. optionalPath + optional:
        // an api without gateway mode stays bootable; when absent, context verification stays fail-closed
        // (a presented header is refused), exactly as with a missing file today.
        { path: 'idlezero-context-public', map: { publicPem: 'GATEWAY_CONTEXT_PUBLIC_KEY' }, optional: ['publicPem'], validate: { publicPem: 'pem' }, optionalPath: true },
      ],
      allowRootFallback: true, // legacy api creds files may predate the scoped AppRole token
    },
    fetchImpl,
    env,
  );
}
