import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadVaultSecretsIntoEnv, type VaultReadSpec } from './vault-secrets';

/** Contract tests for the shared boot loader (design/VAULT-SENSITIVE-KEYS-PLAN.md §4).
 *  Every test builds its OWN env object — process.env is never touched. */
describe('loadVaultSecretsIntoEnv (per-consumer contract)', () => {
  let dir: string;
  const tokenFile = (content: string): string => {
    const f = join(dir, 'token.txt');
    writeFileSync(f, content);
    return f;
  };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'vault-boot-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const kv = (data: Record<string, unknown>) =>
    ({ ok: true, status: 200, json: async () => ({ data: { data } }) }) as unknown as Response;
  const httpErr = (status: number) => ({ ok: false, status, json: async () => ({}) }) as unknown as Response;

  const baseEnv = (over: Record<string, string | undefined> = {}): NodeJS.ProcessEnv =>
    ({ VAULT_ADDR: 'http://vault:8200', VAULT_TOKEN: 't', ...over }) as NodeJS.ProcessEnv;

  const reads = (r: VaultReadSpec[]) => ({ reads: r });

  it('dev no-op ONLY when VAULT_ADDR itself is absent (env-only source, nothing loaded)', async () => {
    const env = { SESSION_SECRET: 'from-env' } as NodeJS.ProcessEnv;
    const fetchImpl = jest.fn();
    const res = await loadVaultSecretsIntoEnv(reads([{ path: 'idlezero-gateway', required: ['SESSION_SECRET'] }]), fetchImpl, env);
    expect(res.source).toBe('env');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('an EMPTY VAULT_ADDR is a misconfiguration → throws (never treated as "no Vault")', async () => {
    const env = { VAULT_ADDR: '', VAULT_TOKEN: 't' } as NodeJS.ProcessEnv;
    await expect(loadVaultSecretsIntoEnv(reads([{ path: 'idlezero-gateway', required: ['SESSION_SECRET'] }]), jest.fn(), env))
      .rejects.toThrow(/empty/i);
  });

  it('VAULT_ADDR set + NO resolvable token → throws (never silently degrades to env-only)', async () => {
    const env = baseEnv({ VAULT_TOKEN: undefined, VAULT_CREDENTIALS_FILE: join(dir, 'missing.txt') });
    await expect(loadVaultSecretsIntoEnv(reads([{ path: 'idlezero-gateway', required: ['SESSION_SECRET'] }]), jest.fn(), env))
      .rejects.toThrow(/token/i);
  });

  it('VAULT_ADDR set + EMPTY token file → throws too (empty ≠ configured)', async () => {
    const env = baseEnv({ VAULT_TOKEN: undefined, VAULT_CREDENTIALS_FILE: tokenFile('') });
    await expect(loadVaultSecretsIntoEnv(reads([{ path: 'idlezero-gateway', required: ['SESSION_SECRET'] }]), jest.fn(), env))
      .rejects.toThrow(/token/i);
  });

  it('loads each read path, exports ONLY declared fields under their mapped names, ignores unknown fields', async () => {
    const env = baseEnv();
    const fetchImpl = jest.fn(async (url: string) => {
      if (String(url).includes('/idlezero-gateway')) return kv({ SESSION_SECRET: 's1', CSRF_SECRET: 'c1', SNEAKY: 'x' });
      return kv({ OIDC_CLIENT_SECRET: 'o1' });
    }) as unknown as typeof fetch;
    const res = await loadVaultSecretsIntoEnv(
      reads([
        { path: 'idlezero-gateway', required: ['SESSION_SECRET', 'CSRF_SECRET'] },
        { path: 'idlezero-oidc', required: ['OIDC_CLIENT_SECRET'] },
      ]),
      fetchImpl,
      env,
    );
    expect(env.SESSION_SECRET).toBe('s1');
    expect(env.CSRF_SECRET).toBe('c1');
    expect(env.OIDC_CLIENT_SECRET).toBe('o1');
    expect(env.SNEAKY).toBeUndefined(); // unknown fields are never blindly exported
    expect(res.loaded.sort()).toEqual(['CSRF_SECRET', 'OIDC_CLIENT_SECRET', 'SESSION_SECRET']);
  });

  it('an explicitly-set env var WINS over the Vault value (debug override) and still satisfies required', async () => {
    const env = baseEnv({ SESSION_SECRET: 'operator-set' });
    const fetchImpl = jest.fn(async () => kv({ SESSION_SECRET: 'vault-value', CSRF_SECRET: 'c1' })) as unknown as typeof fetch;
    await loadVaultSecretsIntoEnv(reads([{ path: 'idlezero-gateway', required: ['SESSION_SECRET', 'CSRF_SECRET'] }]), fetchImpl, env);
    expect(env.SESSION_SECRET).toBe('operator-set');
    expect(env.CSRF_SECRET).toBe('c1');
  });

  it('a REQUIRED field missing from the doc AND from env → throws BEFORE any partial export is usable', async () => {
    const env = baseEnv();
    const fetchImpl = jest.fn(async () => kv({ SESSION_SECRET: 's1' })) as unknown as typeof fetch;
    await expect(
      loadVaultSecretsIntoEnv(reads([{ path: 'idlezero-gateway', required: ['SESSION_SECRET', 'CSRF_SECRET'] }]), fetchImpl, env),
    ).rejects.toThrow(/CSRF_SECRET/);
  });

  it('an EMPTY required field counts as missing (never boots on an empty secret)', async () => {
    const env = baseEnv();
    const fetchImpl = jest.fn(async () => kv({ SESSION_SECRET: '' })) as unknown as typeof fetch;
    await expect(loadVaultSecretsIntoEnv(reads([{ path: 'idlezero-gateway', required: ['SESSION_SECRET'] }]), fetchImpl, env))
      .rejects.toThrow(/SESSION_SECRET/);
  });

  it('map: {} translates a Vault field to a DIFFERENT env name (privatePem → GATEWAY_CONTEXT_PRIVATE_KEY)', async () => {
    const env = baseEnv();
    const pem = '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n';
    const fetchImpl = jest.fn(async () => kv({ privatePem: pem })) as unknown as typeof fetch;
    await loadVaultSecretsIntoEnv(
      reads([{ path: 'idlezero-gateway-context', map: { privatePem: 'GATEWAY_CONTEXT_PRIVATE_KEY' }, required: ['privatePem'], validate: { privatePem: 'pem' } }]),
      fetchImpl,
      env,
    );
    expect(env.GATEWAY_CONTEXT_PRIVATE_KEY).toBe(pem);
  });

  it('a malformed PEM under validate:pem → throws naming the field, value NOT exported', async () => {
    const env = baseEnv();
    const fetchImpl = jest.fn(async () => kv({ privatePem: 'not-a-pem' })) as unknown as typeof fetch;
    await expect(
      loadVaultSecretsIntoEnv(
        reads([{ path: 'idlezero-gateway-context', map: { privatePem: 'GATEWAY_CONTEXT_PRIVATE_KEY' }, required: ['privatePem'], validate: { privatePem: 'pem' } }]),
        fetchImpl,
        env,
      ),
    ).rejects.toThrow(/privatePem/);
    expect(env.GATEWAY_CONTEXT_PRIVATE_KEY).toBeUndefined();
  });

  it('optional read (optionalPath) tolerates a 404 path — required reads do not', async () => {
    const env = baseEnv();
    const fetchImpl = jest.fn(async () => httpErr(404)) as unknown as typeof fetch;
    await expect(
      loadVaultSecretsIntoEnv(reads([{ path: 'idlezero-context-public', map: { publicPem: 'GATEWAY_CONTEXT_PUBLIC_KEY' }, optionalPath: true }]), fetchImpl, env),
    ).resolves.toMatchObject({ source: 'vault' });
    await expect(
      loadVaultSecretsIntoEnv(reads([{ path: 'idlezero-gateway', required: ['SESSION_SECRET'] }]), fetchImpl, env),
    ).rejects.toThrow(/idlezero-gateway/);
  });

  it('Vault unreachable while configured → throws (fail-closed)', async () => {
    const env = baseEnv();
    const fetchImpl = jest.fn(async () => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof fetch;
    await expect(loadVaultSecretsIntoEnv(reads([{ path: 'idlezero-gateway', required: ['SESSION_SECRET'] }]), fetchImpl, env))
      .rejects.toThrow(/unreachable/i);
  });

  it('403 → ONE AppRole re-login self-heal, fresh token reused for the remaining reads', async () => {
    const creds = tokenFile('SCOPED_TOKEN=stale\nVAULT_ROLE_ID=r1\nVAULT_SECRET_ID=s1\n');
    const env = baseEnv({ VAULT_TOKEN: undefined, VAULT_CREDENTIALS_FILE: creds });
    const calls: string[] = [];
    const fetchImpl = jest.fn(async (url: string, init?: RequestInit) => {
      calls.push(String(url));
      if (String(url).includes('/auth/approle/login')) {
        return { ok: true, status: 200, json: async () => ({ auth: { client_token: 'fresh' } }) } as unknown as Response;
      }
      const tok = (init?.headers as Record<string, string>)['X-Vault-Token'];
      if (tok === 'stale') return httpErr(403);
      if (String(url).includes('/idlezero-gateway')) return kv({ SESSION_SECRET: 's1', CSRF_SECRET: 'c1' });
      return kv({ OIDC_CLIENT_SECRET: 'o1' });
    }) as unknown as typeof fetch;
    await loadVaultSecretsIntoEnv(
      reads([
        { path: 'idlezero-gateway', required: ['SESSION_SECRET', 'CSRF_SECRET'] },
        { path: 'idlezero-oidc', required: ['OIDC_CLIENT_SECRET'] },
      ]),
      fetchImpl,
      env,
    );
    expect(env.OIDC_CLIENT_SECRET).toBe('o1');
    expect(calls.filter((u) => u.includes('/auth/approle/login'))).toHaveLength(1); // ONE re-login, token reused
  });
});
