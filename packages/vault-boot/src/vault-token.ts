import { readFileSync } from 'node:fs';

/**
 * The ONE place that resolves a consumer's Vault token (shared by the boot-time secret loader AND any runtime
 * client). Precedence — LEAST privilege first (defense-in-depth):
 *   1. an explicit VAULT_TOKEN env (an operator-supplied scoped token),
 *   2. the SCOPED_TOKEN its init job issued via the consumer's AppRole/policy (restricted to its own paths),
 *   3. the ROOT_TOKEN fallback — ONLY when `allowRootFallback` is set (legacy api creds files); NEW consumers
 *      (gateway, keycloak-env) never enable it: their token volumes must never contain root material
 *      (design/VAULT-SENSITIVE-KEYS-PLAN.md §2).
 * The file is the consumer's own mounted credentials file (VAULT_CREDENTIALS_FILE). A missing/unreadable file
 * → undefined — the LOADER decides whether that is fatal (it is, whenever VAULT_ADDR is set). Dep-free so a
 * pre-DI boot loader can use it.
 */
export function resolveToken(env: NodeJS.ProcessEnv = process.env, opts: { allowRootFallback?: boolean } = {}): string | undefined {
  if (env.VAULT_TOKEN) return env.VAULT_TOKEN;
  const file = env.VAULT_CREDENTIALS_FILE ?? '/vault-credentials/idlezero-vault-keys.txt';
  try {
    const txt = readFileSync(file, 'utf8');
    const scoped = txt.match(/^SCOPED_TOKEN=(.+)$/m);
    if (scoped) return scoped[1].trim();
    if (opts.allowRootFallback) {
      const root = txt.match(/^ROOT_TOKEN=(.+)$/m);
      return root ? root[1].trim() : undefined;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/** The consumer's AppRole LOGIN credentials (role_id + secret_id) from its scoped creds file — undefined if
 *  absent. These let it mint a FRESH scoped token when the current one lapses (self-heal). */
export function readAppRoleCreds(env: NodeJS.ProcessEnv = process.env): { roleId: string; secretId: string } | undefined {
  const file = env.VAULT_CREDENTIALS_FILE ?? '/vault-credentials/idlezero-vault-keys.txt';
  try {
    const txt = readFileSync(file, 'utf8');
    const roleId = txt.match(/^VAULT_ROLE_ID=(.+)$/m)?.[1]?.trim();
    const secretId = txt.match(/^VAULT_SECRET_ID=(.+)$/m)?.[1]?.trim();
    return roleId && secretId ? { roleId, secretId } : undefined;
  } catch {
    return undefined;
  }
}

/** Mint a fresh SCOPED token via an AppRole login (self-heal on token expiry). undefined (never throws) when
 *  creds/login are unavailable, so the caller surfaces its original error unchanged. Never logs the token. */
export async function appRoleLogin(
  addr: string,
  fetchImpl: typeof fetch = fetch,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  const creds = readAppRoleCreds(env);
  if (!creds) return undefined;
  try {
    const res = await fetchImpl(`${addr.replace(/\/$/, '')}/v1/auth/approle/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role_id: creds.roleId, secret_id: creds.secretId }),
    });
    if (!res.ok) return undefined;
    const body = (await res.json()) as { auth?: { client_token?: string } };
    return body?.auth?.client_token ?? undefined;
  } catch {
    return undefined;
  }
}
