/**
 * The OBO in-memory token cache (AUTH-ARCHITECTURE §4.4, W4) — the per-user, SESSION-BOUND store of (1) the SSO
 * subject token (the backend-API access token captured at the W3 callback) and (2) the exchanged delegated ARM
 * tokens. Everything here is PURELY IN-MEMORY:
 *  - NEVER persisted, NEVER serialized off-box, NEVER returned to the browser (§4.4/§5.3/T6).
 *  - NO `offline_access` / refresh-token hoarding — a delegated token is short-lived; on expiry the op re-exchanges.
 *  - Evicted on logout / session destroy (`evictSession`) + a TTL backstop (an entry past its expiry is treated as
 *    absent — a stale in-memory map entry never serves an expired token).
 *
 * SESSION-BOUND KEYS (codex R1 [MED] — not bare userId): both maps key on the express `sessionId`, so (a) a
 * concurrent LOCAL-login session for the same userId shares NO subject token (it never got one — only the SSO
 * callback populates it), so OBO refuses for local login; (b) a user linked to multiple tenants via distinct SSO
 * sessions never cross-uses a token. The delegated key ALSO includes `tenantId + scope` (codex R2 [MED]) so a cache
 * hit can never return a token minted for a DIFFERENT tenant/scope than the requested op.
 *
 * NOT part of the worker's DI (the OBO layer is interactive-only, §4.4) — the reconcile worker never sees this.
 */
import { Injectable } from '@nestjs/common';
import type { OnBehalfOf } from './delegated-credential';

/** The SSO subject token for a session — the backend-API access token (the OBO subject) + the identity it belongs to. */
export interface SubjectTokenEntry {
  token: string;
  expiresAt: number; // epoch ms — TTL capped at the access-token expiry
  userId: string;
  tid: string;
  oid: string;
}

/** A cached delegated ARM token (short-lived) + the on-behalf-of identity so a cache hit re-wraps with the same actor. */
export interface DelegatedTokenEntry {
  token: string;
  expiresAt: number; // epoch ms
  onBehalfOf: OnBehalfOf;
}

/** The ARM delegated scope this wave (the one scope the OBO exchange requests). */
export const ARM_DELEGATED_SCOPE = 'https://management.azure.com/user_impersonation';

@Injectable()
export class DelegatedTokenCache {
  private readonly sessionEvictors = new Set<(sessionId: string) => void>();
  onSessionEvicted(fn: (sessionId: string) => void): () => void {
    this.sessionEvictors.add(fn); return () => { this.sessionEvictors.delete(fn); };
  }

  /** sessionId → the SSO subject token. Populated ONLY at a successful SSO callback (§5b). */
  private readonly subjects = new Map<string, SubjectTokenEntry>();
  /** `sessionId | tenantId | scope` → the exchanged delegated ARM token. */
  private readonly delegated = new Map<string, DelegatedTokenEntry>();

  private now(): number {
    return Date.now();
  }

  private delegatedKey(sessionId: string, tenantId: string, scope: string): string {
    return `${sessionId}|${tenantId}|${scope}`;
  }

  /** Store the SSO subject token for a session (post-regenerate sessionId). Only called when OBO is enabled. */
  putSubject(sessionId: string, entry: SubjectTokenEntry): void {
    this.subjects.set(sessionId, entry);
  }

  /** Read the SSO subject token for a session — absent (undefined) for a local-login session OR when expired. */
  getSubject(sessionId: string): SubjectTokenEntry | undefined {
    const e = this.subjects.get(sessionId);
    if (!e) return undefined;
    if (e.expiresAt <= this.now()) {
      this.subjects.delete(sessionId); // TTL backstop — a stale entry never serves an expired token
      return undefined;
    }
    return e;
  }

  /** Cache an exchanged delegated ARM token for (session, tenant, scope). */
  putDelegated(sessionId: string, tenantId: string, scope: string, entry: DelegatedTokenEntry): void {
    this.delegated.set(this.delegatedKey(sessionId, tenantId, scope), entry);
  }

  /** Read a cached delegated ARM token — absent when missing OR expired (never serves an expired token). */
  getDelegated(sessionId: string, tenantId: string, scope: string): DelegatedTokenEntry | undefined {
    const key = this.delegatedKey(sessionId, tenantId, scope);
    const e = this.delegated.get(key);
    if (!e) return undefined;
    if (e.expiresAt <= this.now()) {
      this.delegated.delete(key); // TTL backstop
      return undefined;
    }
    return e;
  }

  /**
   * Drop EVERY OBO entry for a session — the subject token + all its delegated tokens (across tenants/scopes). Called
   * on logout / session destroy (§5c, T6). Sweeps the delegated map by the sessionId prefix so no delegated token
   * outlives the session that minted it.
   */
  evictSession(sessionId: string): void {
    for (const fn of this.sessionEvictors) fn(sessionId);
    this.subjects.delete(sessionId);
    const prefix = `${sessionId}|`;
    for (const key of this.delegated.keys()) {
      if (key.startsWith(prefix)) this.delegated.delete(key);
    }
  }
}
