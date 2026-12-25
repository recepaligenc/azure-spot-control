import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { appRoleLogin, resolveToken } from './vault-token';

/** The KV-v2 path for an account's cloud credential — ORG + account scoped (physical isolation mirrors the per-org
 *  Mongo collections). The org segment is the boundary; the per-org Vault policy restricts the api token to
 *  `secret/{data,metadata}/orgs/+/accounts/+` (single-segment globs, least-privilege). */
/**
 * Both segments are validated HERE, at the single construction point, so the traversal guard holds even if a future
 * caller bypasses `AccountSecretStore` (codex impl-R2-3). Ids are generated as `'a' + 24 hex` / cuid-style, so the
 * alphanumeric grammar is deliberately a superset of the generators — narrow enough to make `../` and its encoded
 * forms impossible, wide enough not to reject a legitimately-generated id.
 */
const SAFE_PATH_SEGMENT = /^[a-z0-9]+$/i;
export const accountSecretPath = (orgId: string, accountId: string): string => {
  if (!SAFE_PATH_SEGMENT.test(orgId ?? '') || !SAFE_PATH_SEGMENT.test(accountId ?? '')) {
    throw new Error('refusing to build an account secret path from an unsafe segment'); // no value echoed
  }
  return `orgs/${orgId}/accounts/${accountId}`;
};

/**
 * Minimal HashiCorp Vault KV-v2 client (read / write / delete), Node-stdlib `fetch` only — no `node-vault` dep to
 * audit/pin (mirrors the boot-time loader). It is the ONE seam every secret store goes through, so per-account cloud
 * credentials live in Vault ORG+USER-scoped (`secret/orgs/<orgId>/accounts/<accountId>`) instead of encrypted-in-Mongo
 * (§5.3). `configured` is false when VAULT_ADDR/token are absent (bare dev) — callers then fall back to their prior
 * at-rest path; when configured, a failed Vault op THROWS (fail-closed, never a silent weaker store).
 *
 * Token: a SCOPED AppRole token (policy `idlezero-api`) from the api's own least-privilege mount (never the root token,
 * which lives on a volume the api doesn't mount). The token is PERIODIC — this client RENEWS it on a timer so a
 * long-running process never hits expiry — and on a 403 it RE-LOGINS via the AppRole `role_id`/`secret_id` (self-heal),
 * so a lapsed/expired token recovers without a redeploy (codex: a static 32-day token would otherwise fail closed).
 */
@Injectable()
export class VaultClient implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(VaultClient.name);
  private readonly addr = (process.env.VAULT_ADDR ?? '').replace(/\/$/, '');
  private token: string | undefined = resolveToken();
  private renewTimer?: ReturnType<typeof setInterval>;
  private lastReloginAt = 0;
  private static readonly RENEW_EVERY_MS = 12 * 60 * 60 * 1000; // 12h — comfortably inside the 720h token period
  private static readonly RELOGIN_COOLDOWN_MS = 30 * 1000; // don't re-login more than once per 30s on repeated 403s

  /** True when Vault is wired (addr + a token). Callers gate on this to keep a no-vault dev run working. */
  get configured(): boolean {
    return !!this.addr && !!this.token;
  }

  onModuleInit(): void {
    // Keep the PERIODIC scoped token alive: renew-self on a timer so the token never expires under a long-running
    // process. `unref` so this timer never keeps the process alive on its own. No-op when Vault is unconfigured (dev).
    if (!this.configured) return;
    this.renewTimer = setInterval(() => void this.renewSelf(), VaultClient.RENEW_EVERY_MS);
    this.renewTimer.unref?.();
  }
  onModuleDestroy(): void {
    if (this.renewTimer) clearInterval(this.renewTimer);
  }

  /** Read a KV-v2 secret's data object at `path` (relative to the `secret/` mount). null if the path has no secret. */
  async read(path: string): Promise<Record<string, unknown> | null> {
    this.assertConfigured('read');
    const res = await this.fetchOrRelogin(`/v1/secret/data/${path}`);
    if (res.status === 404) return null; // no secret at this path
    if (!res.ok) throw new Error(`Vault read ${path} failed: HTTP ${res.status}`);
    const body = (await res.json()) as { data?: { data?: Record<string, unknown> } };
    return body?.data?.data ?? null;
  }

  /** Write (create/overwrite) a KV-v2 secret's data at `path`. `data` is the secret material + any metadata fields. */
  async write(path: string, data: Record<string, unknown>): Promise<void> {
    this.assertConfigured('write');
    const res = await this.fetchOrRelogin(`/v1/secret/data/${path}`, {
      method: 'POST',
      body: JSON.stringify({ data }),
    });
    if (!res.ok) throw new Error(`Vault write ${path} failed: HTTP ${res.status}`);
  }

  /** Permanently delete ALL versions + metadata of a KV-v2 secret at `path` (on account offboard). Idempotent. */
  async destroy(path: string): Promise<void> {
    this.assertConfigured('destroy');
    const res = await this.fetchOrRelogin(`/v1/secret/metadata/${path}`, { method: 'DELETE' });
    if (!res.ok && res.status !== 404) throw new Error(`Vault destroy ${path} failed: HTTP ${res.status}`);
  }

  private assertConfigured(op: string): void {
    if (!this.configured) throw new Error(`Vault is not configured (VAULT_ADDR/token) — cannot ${op} a secret`);
  }

  /** A KV op that self-heals on token expiry: a 403 triggers ONE AppRole re-login, then the op is retried once. A
   *  genuine policy denial 403 simply 403s again (the fresh token has the same policy) — surfaced to the caller. */
  private async fetchOrRelogin(pathAndQuery: string, init?: RequestInit): Promise<Response> {
    const res = await this.fetch(pathAndQuery, init);
    if (res.status === 403 && (await this.relogin())) {
      return this.fetch(pathAndQuery, init); // retry once with the freshly-minted token
    }
    return res;
  }

  /** Renew the periodic token; if renewal is refused (token already lapsed), fall back to an AppRole re-login. */
  private async renewSelf(): Promise<void> {
    try {
      const res = await this.fetch('/v1/auth/token/renew-self', { method: 'POST', body: JSON.stringify({}) });
      if (!res.ok) {
        this.logger.warn(`Vault token renew-self failed (HTTP ${res.status}) — attempting AppRole re-login`);
        await this.relogin();
      }
    } catch (err) {
      this.logger.warn(`Vault token renew-self error: ${err instanceof Error ? err.message : 'unknown'}`);
    }
  }

  /** Self-heal: re-login via the AppRole role_id/secret_id in the api's scoped mount → a fresh scoped token (the shared
   *  `appRoleLogin`). Returns false (no throw) when the credentials/login are unavailable, so a caller's original 403 is
   *  surfaced unchanged. COOLDOWN: a genuine policy-denial 403 isn't fixed by a fresh token (same policy), so we don't
   *  mint one on every such call — only re-login once per RELOGIN_COOLDOWN_MS (bounds the login rate, codex LOW). */
  private async relogin(): Promise<boolean> {
    const now = Date.now();
    if (now - this.lastReloginAt < VaultClient.RELOGIN_COOLDOWN_MS) return false;
    this.lastReloginAt = now;
    const fresh = await appRoleLogin(this.addr);
    if (!fresh) return false;
    this.token = fresh; // NEVER logged — only the token id lives here, never printed
    this.logger.log('Vault scoped token refreshed via AppRole re-login (self-heal)');
    return true;
  }

  private fetch(pathAndQuery: string, init?: RequestInit): Promise<Response> {
    return fetch(`${this.addr}${pathAndQuery}`, {
      ...init,
      headers: { 'X-Vault-Token': this.token as string, 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
    });
  }
}
