import { appRoleLogin, resolveToken } from './vault-token';

/**
 * Shared boot-time secret loader (design/VAULT-SENSITIVE-KEYS-PLAN.md §4) — pulls a CONSUMER SPEC's secret
 * paths from HashiCorp Vault (KV-v2 under `secret/`) into an env object BEFORE the app reads its config.
 *
 * Contract (the §1.4 one-engine rules, identical for api and gateway):
 * - "Configured" = VAULT_ADDR is set, full stop. No VAULT_ADDR → dev no-op (env-only). VAULT_ADDR set but no
 *   resolvable token → THROW (never silently degrade to env-only).
 * - Explicit env always wins over the Vault value (debug override) and satisfies required-ness.
 * - Only DECLARED fields (required/optional/map keys) are exported — unknown returned fields are ignored.
 * - A required field that ends up neither explicitly-set nor non-empty-from-Vault → THROW before config loads.
 * - validate: { field: 'pem' } shape-checks a PEM before export; a malformed value THROWS, nothing exported.
 * - FAIL-CLOSED on unreachable/sealed/missing paths — except `optionalPath: true` reads, which tolerate a 404
 *   (used for migration-window reads like the transitional context public key).
 * - On 403, ONE AppRole re-login self-heal; the fresh token is reused for all remaining reads.
 * - NOT transactional across reads: fields already exported stay exported when a LATER read/required check
 *   throws. Boot callers treat any throw as fatal (process exit), so a partial env is never observed by a
 *   running app — do not call this from a context that survives the throw.
 */
export interface VaultReadSpec {
  /** KV-v2 path under `secret/` (e.g. "idlezero-gateway"). */
  path: string;
  /** Fields that MUST be present (explicit env or non-empty Vault value) after this read. */
  required?: string[];
  /** Fields exported when present, without failing when absent. */
  optional?: string[];
  /** Vault-field → env-name translations (unmapped declared fields export under their own names). */
  map?: Record<string, string>;
  /** Per-field shape validation before export. */
  validate?: Record<string, 'pem'>;
  /** Tolerate a 404 on the whole path (migration-window reads). Required fields still enforce afterwards. */
  optionalPath?: boolean;
}

export interface VaultBootSpec {
  reads: VaultReadSpec[];
  /** Legacy api creds files may fall back to ROOT_TOKEN; new consumers never set this. */
  allowRootFallback?: boolean;
}

const PEM_RE = /^-----BEGIN [A-Z0-9 ]+-----[\s\S]+-----END [A-Z0-9 ]+-----\s*$/;

export async function loadVaultSecretsIntoEnv(
  spec: VaultBootSpec,
  fetchImpl: typeof fetch = fetch,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ loaded: string[]; source: 'vault' | 'env' }> {
  const addr = env.VAULT_ADDR;
  if (addr === undefined) return { loaded: [], source: 'env' }; // dev no-op ONLY when VAULT_ADDR is truly ABSENT
  if (addr === '') {
    // An EMPTY VAULT_ADDR is a misconfiguration, not "not configured" — fail loudly (codex V1-B4).
    throw new Error('VAULT_ADDR is set but empty — refusing to treat a misconfigured Vault as "no Vault"');
  }

  let token = resolveToken(env, { allowRootFallback: spec.allowRootFallback });
  if (!token) {
    throw new Error(
      'Vault is configured (VAULT_ADDR set) but no token could be resolved (VAULT_TOKEN / VAULT_CREDENTIALS_FILE missing, unreadable, or empty) — refusing to boot on env-only secrets',
    );
  }

  const base = addr.replace(/\/$/, '');
  let reloggedIn = false;
  const loaded: string[] = [];

  const readPath = async (path: string): Promise<Record<string, unknown> | undefined> => {
    const url = `${base}/v1/secret/data/${path}`;
    let res: Response;
    try {
      res = await fetchImpl(url, { headers: { 'X-Vault-Token': token as string } });
    } catch (err) {
      throw new Error(`Vault unreachable at ${addr} (VAULT_ADDR set but no connection): ${(err as Error).message}`);
    }
    if (res.status === 403 && !reloggedIn) {
      // BOOT-TIME SELF-HEAL: the persisted scoped token may have lapsed while the consumer was down. Mint a
      // fresh one via the AppRole creds in the same scoped mount + retry ONCE (then reuse for later reads).
      reloggedIn = true;
      const fresh = await appRoleLogin(base, fetchImpl, env);
      if (fresh) {
        token = fresh;
        return readPath(path);
      }
    }
    if (res.status === 404) return undefined;
    if (!res.ok) {
      throw new Error(`Vault read of secret/${path} failed: HTTP ${res.status} (sealed? missing? bad token?)`);
    }
    const body = (await res.json()) as { data?: { data?: Record<string, unknown> } };
    return body?.data?.data && typeof body.data.data === 'object' ? body.data.data : undefined;
  };

  for (const read of spec.reads) {
    const data = await readPath(read.path);
    if (data === undefined && !read.optionalPath) {
      throw new Error(`Vault returned no data at secret/${read.path} (is it seeded?)`);
    }
    const declared = [...(read.required ?? []), ...(read.optional ?? []), ...Object.keys(read.map ?? {})];
    for (const field of [...new Set(declared)]) {
      const envName = read.map?.[field] ?? field;
      const value = data?.[field];
      if (env[envName] !== undefined) continue; // explicit env wins; also satisfies required-ness
      if (value == null || String(value) === '') continue; // absent/empty — required check below decides
      const str = String(value);
      if (read.validate?.[field] === 'pem' && !PEM_RE.test(str)) {
        throw new Error(`Vault field ${field} at secret/${read.path} is not a valid PEM — refusing to export`);
      }
      env[envName] = str;
      loaded.push(envName);
    }
    for (const field of read.required ?? []) {
      const envName = read.map?.[field] ?? field;
      if (env[envName] === undefined || env[envName] === '') {
        throw new Error(`required secret field ${field} (env ${envName}) is missing/empty at secret/${read.path} — refusing to boot`);
      }
    }
  }
  return { loaded, source: 'vault' };
}
