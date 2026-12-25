import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VaultClient } from './vault-client.service';

describe('VaultClient (KV-v2 read/write/destroy)', () => {
  const orig = { fetch: global.fetch, addr: process.env.VAULT_ADDR, tok: process.env.VAULT_TOKEN, file: process.env.VAULT_CREDENTIALS_FILE };
  afterEach(() => {
    global.fetch = orig.fetch;
    process.env.VAULT_ADDR = orig.addr;
    process.env.VAULT_TOKEN = orig.tok;
    process.env.VAULT_CREDENTIALS_FILE = orig.file;
    jest.restoreAllMocks();
  });

  const withVault = () => {
    process.env.VAULT_ADDR = 'http://vault:8200';
    process.env.VAULT_TOKEN = 't';
    return new VaultClient();
  };
  const resp = (status: number, json: unknown = {}) => ({ ok: status >= 200 && status < 300, status, json: async () => json }) as unknown as Response;

  it('configured=false without addr/token → every op throws (fail-closed, no silent weaker store)', async () => {
    delete process.env.VAULT_ADDR;
    delete process.env.VAULT_TOKEN;
    process.env.VAULT_CREDENTIALS_FILE = '/nonexistent';
    const c = new VaultClient();
    expect(c.configured).toBe(false);
    await expect(c.read('x')).rejects.toThrow(/not configured/i);
    await expect(c.write('x', {})).rejects.toThrow(/not configured/i);
  });

  it('read returns the KV-v2 inner data object + sends the token header', async () => {
    const c = withVault();
    global.fetch = jest.fn(async () => resp(200, { data: { data: { clientSecret: 'sek' } } })) as unknown as typeof fetch;
    await expect(c.read('orgs/o1/accounts/a1')).resolves.toEqual({ clientSecret: 'sek' });
    expect(global.fetch).toHaveBeenCalledWith(
      'http://vault:8200/v1/secret/data/orgs/o1/accounts/a1',
      expect.objectContaining({ headers: expect.objectContaining({ 'X-Vault-Token': 't' }) }),
    );
  });

  it('read → null when the path has no secret (404)', async () => {
    const c = withVault();
    global.fetch = jest.fn(async () => resp(404)) as unknown as typeof fetch;
    await expect(c.read('orgs/o1/accounts/missing')).resolves.toBeNull();
  });

  it('write POSTs the material wrapped in {data} at the org+account path', async () => {
    const c = withVault();
    const f = jest.fn(async () => resp(200));
    global.fetch = f as unknown as typeof fetch;
    await c.write('orgs/o1/accounts/a1', { clientSecret: 'sek', addedByUserId: 'u1' });
    expect(f).toHaveBeenCalledWith(
      'http://vault:8200/v1/secret/data/orgs/o1/accounts/a1',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ data: { clientSecret: 'sek', addedByUserId: 'u1' } }) }),
    );
  });

  it('write fail-closed: a non-2xx → throws (never a silent weaker at-rest store)', async () => {
    const c = withVault();
    global.fetch = jest.fn(async () => resp(403)) as unknown as typeof fetch;
    await expect(c.write('orgs/o1/accounts/a1', {})).rejects.toThrow(/403|failed/i);
  });

  it('destroy deletes the metadata (all versions); a 404 is idempotent-OK', async () => {
    const c = withVault();
    const f = jest.fn(async () => resp(404));
    global.fetch = f as unknown as typeof fetch;
    await expect(c.destroy('orgs/o1/accounts/gone')).resolves.toBeUndefined();
    expect(f).toHaveBeenCalledWith('http://vault:8200/v1/secret/metadata/orgs/o1/accounts/gone', expect.objectContaining({ method: 'DELETE' }));
  });

  // ── token self-heal (periodic + AppRole re-login on 403) — codex HIGH-2 (no 32-day fail-closed) ─────────────────
  const tokenOf = (init: RequestInit) => (init.headers as Record<string, string>)?.['X-Vault-Token'];
  // A real temp creds file (spying node:fs.readFileSync is non-configurable) with the api's scoped material.
  const credsFile = (body: string): string => {
    const dir = mkdtempSync(join(tmpdir(), 'vault-creds-'));
    const f = join(dir, 'idlezero-api-token.txt');
    writeFileSync(f, body);
    tmpFiles.push(dir);
    return f;
  };
  const tmpFiles: string[] = [];
  afterEach(() => { tmpFiles.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })); });

  it('a 403 self-heals via AppRole re-login (role_id/secret_id in the scoped mount), then retries with the FRESH token', async () => {
    process.env.VAULT_ADDR = 'http://vault:8200';
    process.env.VAULT_TOKEN = 'expired';
    process.env.VAULT_CREDENTIALS_FILE = credsFile('SCOPED_TOKEN=expired\nVAULT_ROLE_ID=r1\nVAULT_SECRET_ID=s1\n');
    const c = new VaultClient();
    const calls: Array<{ url: string; token?: string }> = [];
    global.fetch = jest.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, token: tokenOf(init) });
      if (url.endsWith('/v1/auth/approle/login')) return resp(200, { auth: { client_token: 'fresh' } });
      return tokenOf(init) === 'fresh' ? resp(200, { data: { data: { clientSecret: 'sek' } } }) : resp(403);
    }) as unknown as typeof fetch;
    await expect(c.read('orgs/o1/accounts/a1')).resolves.toEqual({ clientSecret: 'sek' });
    expect(calls.some((x) => x.url.endsWith('/v1/auth/approle/login'))).toBe(true);
    // the data read was tried with the expired token (403) then RETRIED with the fresh one (200)
    expect(calls.filter((x) => x.url.endsWith('/v1/secret/data/orgs/o1/accounts/a1')).map((x) => x.token)).toEqual(['expired', 'fresh']);
  });

  it('a 403 with NO role_id/secret_id (re-login impossible) surfaces the failure (fail-closed, not a silent pass)', async () => {
    process.env.VAULT_ADDR = 'http://vault:8200';
    process.env.VAULT_TOKEN = 't';
    process.env.VAULT_CREDENTIALS_FILE = credsFile('SCOPED_TOKEN=t\n'); // no role_id/secret_id → no re-login possible
    const c = new VaultClient();
    global.fetch = jest.fn(async () => resp(403)) as unknown as typeof fetch;
    await expect(c.read('orgs/o1/accounts/a1')).rejects.toThrow(/403|failed/i);
  });
});
