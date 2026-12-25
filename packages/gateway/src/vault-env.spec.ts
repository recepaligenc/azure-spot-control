import { GATEWAY_VAULT_SPEC, assertNoEphemeralKeyWhileVaultConfigured, loadGatewaySecrets } from './vault-env';

describe('gateway vault-env (design/VAULT-SENSITIVE-KEYS-PLAN.md §4, Wave V1)', () => {
  it('spec reads idlezero-gateway (SESSION+CSRF both REQUIRED — r3-1), idlezero-oidc, and the V2 context key (mapped + PEM-validated)', () => {
    const paths = GATEWAY_VAULT_SPEC.reads.map((r) => r.path);
    expect(paths).toEqual(['idlezero-gateway', 'idlezero-oidc', 'idlezero-gateway-context']);
    expect(GATEWAY_VAULT_SPEC.reads[0].required).toEqual(['SESSION_SECRET', 'CSRF_SECRET', 'GATEWAY_SESSION_KEYRING_JSON']);
    expect(GATEWAY_VAULT_SPEC.reads[1].required).toEqual(['OIDC_CLIENT_SECRET']);
    expect(GATEWAY_VAULT_SPEC.reads[2]).toMatchObject({
      map: { privatePem: 'GATEWAY_CONTEXT_PRIVATE_KEY' },
      required: ['privatePem'],
      validate: { privatePem: 'pem' },
    });
  });

  it('NEVER enables the root-token fallback (the gateway volume must never hold root material)', () => {
    expect(GATEWAY_VAULT_SPEC.allowRootFallback).toBeUndefined();
  });

  it('loadGatewaySecrets is a dev no-op without VAULT_ADDR (env-only boot unchanged)', async () => {
    const env = { SESSION_SECRET: 'dev' } as NodeJS.ProcessEnv;
    await expect(loadGatewaySecrets(env)).resolves.toMatchObject({ source: 'env' });
  });

  it('ephemeral context key is FORBIDDEN while Vault is configured (no silent dev-key in the vault deployment)', () => {
    const env = { VAULT_ADDR: 'http://vault:8200' } as NodeJS.ProcessEnv;
    expect(() => assertNoEphemeralKeyWhileVaultConfigured(undefined, env)).toThrow(/ephemeral/i);
    expect(() => assertNoEphemeralKeyWhileVaultConfigured('-----BEGIN PRIVATE KEY-----\nx\n-----END PRIVATE KEY-----', env)).not.toThrow();
    expect(() => assertNoEphemeralKeyWhileVaultConfigured(undefined, {} as NodeJS.ProcessEnv)).not.toThrow(); // dev stays allowed
    // an EMPTY (but present) VAULT_ADDR still counts as configured — presence, not truthiness (codex V1-B4)
    expect(() => assertNoEphemeralKeyWhileVaultConfigured(undefined, { VAULT_ADDR: '' } as NodeJS.ProcessEnv)).toThrow(/ephemeral/i);
  });
});
