import { readFileSync } from 'node:fs';
import { convergeContextKey } from './context-key';
import { appRoleLogin, resolveToken } from './vault-token';

/**
 * `vault-keys-init` one-shot entrypoint (compose, Wave V2 — plan §5): converges the gateway's ES256 context
 * keypair in Vault using its OWN scoped AppRole token (policy: CRU on idlezero-gateway-context + idlezero-context-public
 * only; NEVER root). Runs on every `docker compose up`; idempotent; exits non-zero on any incoherence it may
 * not repair. Logs actions and the kid only — never key material.
 */
async function main(): Promise<void> {
  const addr = process.env.VAULT_ADDR?.replace(/\/$/, '');
  if (!addr) throw new Error('VAULT_ADDR is required');
  let token = resolveToken(process.env); // no root fallback — the keys-init volume never holds root material
  if (!token) throw new Error('no scoped token (VAULT_CREDENTIALS_FILE missing/empty) — vault-init must run first');

  const kvUrl = (path: string): string => `${addr}/v1/secret/data/${path}`;
  let reloggedIn = false;
  const request = async (path: string, init: Omit<RequestInit, 'headers'> = {}): Promise<Response> => {
    const res = await fetch(kvUrl(path), { ...init, headers: { 'X-Vault-Token': token as string, 'Content-Type': 'application/json' } });
    if (res.status === 403 && !reloggedIn) {
      // SELF-HEAL (codex V2-B4): the persisted scoped token may have lapsed — mint a fresh one via the
      // AppRole creds in the same mount and retry ONCE; a genuine policy failure still fails below.
      reloggedIn = true;
      const fresh = await appRoleLogin(addr, fetch, process.env);
      if (fresh) {
        token = fresh;
        return request(path, init);
      }
    }
    return res;
  };

  const result = await convergeContextKey({
    readKv: async (path) => {
      const res = await request(path);
      if (res.status === 404) return undefined;
      if (!res.ok) throw new Error(`Vault read of secret/${path} failed: HTTP ${res.status}`);
      const body = (await res.json()) as { data?: { data?: Record<string, string> } };
      return body?.data?.data;
    },
    writeKv: async (path, data) => {
      const res = await request(path, { method: 'POST', body: JSON.stringify({ data }) });
      if (!res.ok) throw new Error(`Vault write of secret/${path} failed: HTTP ${res.status}`);
    },
    readLegacyPrivate: () => {
      const file = process.env.LEGACY_CONTEXT_KEY_FILE ?? '/gateway-keys/context-es256-private.pem';
      try {
        return readFileSync(file, 'utf8');
      } catch (err) {
        // ONLY a genuinely-absent file means "no legacy key" (codex V2-B2). Any other IO failure (EACCES,
        // partial write, transient FS error) must ABORT — failing open here would GENERATE a new key over an
        // existing deployment's real one.
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw new Error(`legacy context key at ${file} is unreadable (${(err as NodeJS.ErrnoException).code}) — refusing to fail open into key generation`);
      }
    },
  });
  console.log(JSON.stringify({ at: 'vault-keys-init', action: result.action, kid: result.kid }));
}

main().catch((err: unknown) => {
  console.error(JSON.stringify({ at: 'vault-keys-init', error: (err as Error).message }));
  process.exit(1);
});
