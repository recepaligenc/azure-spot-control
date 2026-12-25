import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadVaultSecretsIntoEnv } from './vault-secrets';

const okResp = (data: Record<string, unknown>) =>
  ({ ok: true, json: async () => ({ data: { data } }) }) as unknown as Response;

describe('loadVaultSecretsIntoEnv', () => {
  it('loads the Microsoft secret from Vault and refuses enabled OAuth with a client id but without a secret', async () => {
    const base = { SESSION_SECRET: 'ss', CSRF_SECRET: 'cs', COOKIE_SECRET: 'ck', SECRETS_KEY: 'sk', ADMIN_PASSWORD: 'ap' };
    const environment = () => ({ VAULT_ADDR: 'http://vault:8200', VAULT_TOKEN: 't', AZURE_INTERACTIVE_ENABLED: 'true', AUTH_SSO_CLIENT_ID: '11111111-2222-4333-8444-555555555555' });
    const env: NodeJS.ProcessEnv = environment();
    await loadVaultSecretsIntoEnv(jest.fn(async () => okResp({ ...base, AUTH_SSO_CLIENT_SECRET: 'test-entra-secret' })) as unknown as typeof fetch, env);
    expect(env.AUTH_SSO_CLIENT_SECRET).toBe('test-entra-secret');
    await expect(loadVaultSecretsIntoEnv(jest.fn(async () => okResp(base)) as unknown as typeof fetch, environment()))
      .rejects.toThrow(/AUTH_SSO_CLIENT_SECRET/);
    const overridden: NodeJS.ProcessEnv = { ...environment(), AUTH_SSO_CLIENT_SECRET: 'explicit-secret' };
    await loadVaultSecretsIntoEnv(jest.fn(async () => okResp(base)) as unknown as typeof fetch, overridden);
    expect(overridden.AUTH_SSO_CLIENT_SECRET).toBe('explicit-secret');
  });
  it('starts without the Microsoft secret when no client id is configured (PRD-P3-006)', async () => {
    const base = { SESSION_SECRET: 'ss', CSRF_SECRET: 'cs', COOKIE_SECRET: 'ck', SECRETS_KEY: 'sk', ADMIN_PASSWORD: 'ap' };
    const vault = (data: Record<string, unknown>) => jest.fn(async () => okResp(data)) as unknown as typeof fetch;
    const environment = (clientId?: string): NodeJS.ProcessEnv => ({
      VAULT_ADDR: 'http://vault:8200', VAULT_TOKEN: 't', AZURE_INTERACTIVE_ENABLED: 'true',
      ...(clientId === undefined ? {} : { AUTH_SSO_CLIENT_ID: clientId }),
    });
    // no client id (unset, or the empty value Compose passes) and no secret in Vault: the API can start
    for (const env of [environment(), environment('')]) {
      await loadVaultSecretsIntoEnv(vault(base), env);
      expect(env.AUTH_SSO_CLIENT_SECRET).toBeUndefined();
      expect(env.SESSION_SECRET).toBe('ss');
    }
    // a secret that IS in Vault is still exported, client id or not
    const seeded = environment();
    await loadVaultSecretsIntoEnv(vault({ ...base, AUTH_SSO_CLIENT_SECRET: 'test-entra-secret' }), seeded);
    expect(seeded.AUTH_SSO_CLIENT_SECRET).toBe('test-entra-secret');
    // a client id of only spaces counts as configured, exactly as the run-time readers treat it
    await expect(loadVaultSecretsIntoEnv(vault(base), environment('  '))).rejects.toThrow(/AUTH_SSO_CLIENT_SECRET/);
  });
  it('no VAULT_ADDR/token → no-op (source=env), falls back to the environment', async () => {
    const env = { VAULT_CREDENTIALS_FILE: '/nonexistent' } as unknown as NodeJS.ProcessEnv;
    const fetchImpl = jest.fn();
    const res = await loadVaultSecretsIntoEnv(fetchImpl as unknown as typeof fetch, env);
    expect(res).toEqual({ loaded: [], source: 'env' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('reads secret/idlezero-api (KV-v2 shape) into env — filling only UNSET keys (env override wins)', async () => {
    const env = { VAULT_ADDR: 'http://vault:8200', VAULT_TOKEN: 't', SESSION_SECRET: 'preset' } as unknown as NodeJS.ProcessEnv;
    const fetchImpl = jest.fn(async () =>
      okResp({ SESSION_SECRET: 'vaultval', CSRF_SECRET: 'cs', COOKIE_SECRET: 'ck', SECRETS_KEY: 'sk', ADMIN_PASSWORD: 'ap' }),
    );
    const res = await loadVaultSecretsIntoEnv(fetchImpl as unknown as typeof fetch, env);
    expect(res.source).toBe('vault');
    expect(res.loaded.sort()).toEqual(['ADMIN_PASSWORD', 'COOKIE_SECRET', 'CSRF_SECRET', 'SECRETS_KEY']); // SESSION_SECRET was preset → NOT overwritten
    expect(env.SECRETS_KEY).toBe('sk');
    expect(env.SESSION_SECRET).toBe('preset');
    // KV-v2 data path was hit with the token header
    expect(fetchImpl).toHaveBeenCalledWith('http://vault:8200/v1/secret/data/idlezero-api', { headers: { 'X-Vault-Token': 't' } });
  });

  it('exports the OPTIONAL Stripe billing fields when seeded — and still boots without them', async () => {
    const base = { SESSION_SECRET: 'ss', CSRF_SECRET: 'cs', COOKIE_SECRET: 'ck', SECRETS_KEY: 'sk', ADMIN_PASSWORD: 'ap' };
    const stripe = {
      STRIPE_SECRET_KEY: 'sk_test_x',
      STRIPE_WEBHOOK_SECRET: 'whsec_x',
      STRIPE_PRICE_STANDARD: 'p1',
      STRIPE_PRICE_PROFESSIONAL: 'p2',
      STRIPE_PRICE_ENTERPRISE: 'p3',
    };
    // seeded → all five Stripe fields are exported (the incident: they sat in Vault but were not declared)
    const env1 = { VAULT_ADDR: 'http://vault:8200', VAULT_TOKEN: 't' } as unknown as NodeJS.ProcessEnv;
    const fetch1 = jest.fn(async () => okResp({ ...base, ...stripe }));
    const res1 = await loadVaultSecretsIntoEnv(fetch1 as unknown as typeof fetch, env1);
    expect(res1.loaded).toEqual(expect.arrayContaining(Object.keys(stripe)));
    expect(env1.STRIPE_SECRET_KEY).toBe('sk_test_x');
    expect(env1.STRIPE_PRICE_ENTERPRISE).toBe('p3');
    // not seeded → boot still succeeds and exports nothing Stripe (billing stays optional)
    const env2 = { VAULT_ADDR: 'http://vault:8200', VAULT_TOKEN: 't' } as unknown as NodeJS.ProcessEnv;
    const fetch2 = jest.fn(async () => okResp(base));
    const res2 = await loadVaultSecretsIntoEnv(fetch2 as unknown as typeof fetch, env2);
    expect(res2.loaded).not.toEqual(expect.arrayContaining(['STRIPE_SECRET_KEY']));
    expect(env2.STRIPE_SECRET_KEY).toBeUndefined();
  });

  it('exports the optional assistant provider key when seeded', async () => {
    const base = { SESSION_SECRET: 'ss', CSRF_SECRET: 'cs', COOKIE_SECRET: 'ck', SECRETS_KEY: 'sk', ADMIN_PASSWORD: 'ap' };
    const env = { VAULT_ADDR: 'http://vault:8200', VAULT_TOKEN: 't' } as unknown as NodeJS.ProcessEnv;
    const fetchImpl = jest.fn(async () => okResp({ ...base, ASSISTANT_ANTHROPIC_API_KEY: 'test-assistant-key' }));
    const res = await loadVaultSecretsIntoEnv(fetchImpl as unknown as typeof fetch, env);
    expect(res.loaded).toEqual(expect.arrayContaining(['ASSISTANT_ANTHROPIC_API_KEY']));
    expect(env.ASSISTANT_ANTHROPIC_API_KEY).toBe('test-assistant-key');
  });

  it('exports the optional assistant bridge token when seeded (ASSIST-F-004)', async () => {
    const base = { SESSION_SECRET: 'ss', CSRF_SECRET: 'cs', COOKIE_SECRET: 'ck', SECRETS_KEY: 'sk', ADMIN_PASSWORD: 'ap' };
    const env = { VAULT_ADDR: 'http://vault:8200', VAULT_TOKEN: 't' } as unknown as NodeJS.ProcessEnv;
    const fetchImpl = jest.fn(async () => okResp({ ...base, ASSISTANT_BRIDGE_TOKEN: 'test-bridge-token' }));
    const res = await loadVaultSecretsIntoEnv(fetchImpl as unknown as typeof fetch, env);
    expect(res.loaded).toEqual(expect.arrayContaining(['ASSISTANT_BRIDGE_TOKEN']));
    expect(env.ASSISTANT_BRIDGE_TOKEN).toBe('test-bridge-token');
  });

  it('FAIL-CLOSED: Vault configured but returns non-200 → throws (no silent boot with absent secrets)', async () => {
    const env = { VAULT_ADDR: 'http://vault:8200', VAULT_TOKEN: 't' } as unknown as NodeJS.ProcessEnv;
    const fetchImpl = jest.fn(async () => ({ ok: false, status: 503, json: async () => ({}) }) as unknown as Response);
    await expect(loadVaultSecretsIntoEnv(fetchImpl as unknown as typeof fetch, env)).rejects.toThrow(/503|sealed|failed/i);
  });

  it('FAIL-CLOSED: Vault configured but unreachable → throws (never a weak-secret fallback)', async () => {
    const env = { VAULT_ADDR: 'http://vault:8200', VAULT_TOKEN: 't' } as unknown as NodeJS.ProcessEnv;
    const fetchImpl = jest.fn(async () => {
      throw new Error('ECONNREFUSED');
    });
    await expect(loadVaultSecretsIntoEnv(fetchImpl as unknown as typeof fetch, env)).rejects.toThrow(/unreachable/i);
  });

  it('BOOT SELF-HEAL: a 403 (lapsed scoped token) re-logins via the AppRole creds + retries once, then loads', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vs-'));
    try {
      const file = join(dir, 'idlezero-api-token.txt');
      writeFileSync(file, 'SCOPED_TOKEN=expired\nVAULT_ROLE_ID=r1\nVAULT_SECRET_ID=s1\n');
      const env = { VAULT_ADDR: 'http://vault:8200', VAULT_TOKEN: 'expired', VAULT_CREDENTIALS_FILE: file } as unknown as NodeJS.ProcessEnv;
      const tokens: (string | undefined)[] = [];
      const fetchImpl = jest.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith('/v1/auth/approle/login')) return { ok: true, json: async () => ({ auth: { client_token: 'fresh' } }) } as unknown as Response;
        const tok = (init?.headers as Record<string, string>)?.['X-Vault-Token'];
        tokens.push(tok);
        return tok === 'fresh'
          ? okResp({ SESSION_SECRET: 'ss', CSRF_SECRET: 'cs', COOKIE_SECRET: 'ck', SECRETS_KEY: 'sk', ADMIN_PASSWORD: 'ap' })
          : ({ ok: false, status: 403, json: async () => ({}) } as unknown as Response);
      });
      const res = await loadVaultSecretsIntoEnv(fetchImpl as unknown as typeof fetch, env);
      expect(res.source).toBe('vault');
      expect(env.SECRETS_KEY).toBe('sk');
      // read tried with the expired token (403), retried with the fresh one; the SECOND read (the V2
      // idlezero-context-public path) reuses the fresh token — no second re-login.
      expect(tokens).toEqual(['expired', 'fresh', 'fresh']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('VAULT_ADDR set but NO resolvable token → throws (tightened 2026-07-19: never env-fallback while configured)', async () => {
    const env = { VAULT_ADDR: 'http://vault:8200', VAULT_CREDENTIALS_FILE: '/nonexistent' } as unknown as NodeJS.ProcessEnv;
    await expect(loadVaultSecretsIntoEnv(jest.fn() as unknown as typeof fetch, env)).rejects.toThrow(/token/i);
  });

  it('throws when the secret is present but empty (not seeded)', async () => {
    const env = { VAULT_ADDR: 'http://vault:8200', VAULT_TOKEN: 't' } as unknown as NodeJS.ProcessEnv;
    const fetchImpl = jest.fn(async () => ({ ok: true, json: async () => ({ data: {} }) }) as unknown as Response);
    await expect(loadVaultSecretsIntoEnv(fetchImpl as unknown as typeof fetch, env)).rejects.toThrow(/no data|seeded/i);
  });
});

describe('GCP keyring Vault field',()=>{
  it('loads the optional canonical keyring while preserving exact explicit-env precedence',async()=>{
    const base={SESSION_SECRET:'ss',CSRF_SECRET:'cs',COOKIE_SECRET:'ck',SECRETS_KEY:'sk',ADMIN_PASSWORD:'ap',GCP_WIF_SIGNING_KEYRING_JSON:'{"v":1}'};
    const fetchImpl=jest.fn(async()=>okResp(base)) as unknown as typeof fetch;
    const env:NodeJS.ProcessEnv={VAULT_ADDR:'http://vault:8200',VAULT_TOKEN:'t'};
    await loadVaultSecretsIntoEnv(fetchImpl,env);expect(env.GCP_WIF_SIGNING_KEYRING_JSON).toBe(base.GCP_WIF_SIGNING_KEYRING_JSON);
    const override={...env,GCP_WIF_SIGNING_KEYRING_JSON:''};await loadVaultSecretsIntoEnv(fetchImpl,override);
    expect(override.GCP_WIF_SIGNING_KEYRING_JSON).toBe('');
  });
});
