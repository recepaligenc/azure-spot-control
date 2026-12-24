/**
 * The OBO service (AUTH-ARCHITECTURE §3d/§3e, W4) — the INTERACTIVE-ONLY layer that turns a user's SSO session into a
 * DELEGATED ARM credential carrying the USER's OWN Azure RBAC. It is the additive per-user authorization slice for a
 * human-initiated start/stop; it NEVER touches the workload identity, NEVER reads an account credential, and is NEVER
 * injected into the reconcile worker (the CORE INVARIANT §1 — a background op can't reach it, T4/T7).
 *
 * Degradation (§3e): when the delegated token is unavailable (OBO off, no subject token, expired, a Conditional-Access
 * claims-challenge, an exchange failure, or an Azure-forbidden) the op REFUSES with a typed `OboError` — it does NOT
 * fall back to the workload identity. The default is refuse; there is NO owner opt-in for a worker-identity-performed
 * interactive action in this wave.
 */
import { Inject, Injectable, Optional } from '@nestjs/common';
import { DelegatedTokenCache, ARM_DELEGATED_SCOPE } from './delegated-token-cache.service';
import { OBO_EXCHANGE, OboError, ThrowingOboExchange, type OboExchangePort } from './obo-exchange.port';
import { makeDelegatedUserCredential, type DelegatedUserCredential } from './delegated-credential';

@Injectable()
export class OboService {
  constructor(
    private readonly cache: DelegatedTokenCache,
    // Injected as a PROVIDER (the DI lesson — NestJS ignores TS default-param values). @Optional so a module that
    // registers OboService is not FORCED to also register a live exchange; the default throwing binding makes an
    // un-wired live exchange fail loudly (W4-live/GATE-D), never a silent no-op / workload fallback.
    @Optional()
    @Inject(OBO_EXCHANGE)
    private readonly exchange: OboExchangePort = new ThrowingOboExchange(),
  ) {}

  /** The reversible feature flag (§7-W4): default OFF. Off ⇒ the interactive path uses the current workload seam
   *  UNCHANGED (the caller's OFF branch never calls this service), so there is no behavior change when off. */
  enabled(): boolean {
    const v = process.env.AUTH_OBO_ENABLED;
    return v === '1' || v?.toLowerCase() === 'true';
  }

  /**
   * Obtain a DELEGATED ARM credential for the user's session (§3d). Order (each failure is a typed refuse with NO
   * workload fallback and NO Azure side effect at the caller):
   *  1. flag off ⇒ obo-disabled (internal guard — the caller's OFF branch never reaches here).
   *  2. no SSO subject token for this session (e.g. a local-password login) ⇒ obo-no-subject-token (§3e default-refuse).
   *     Assert subject.tid === tenantId (defense-in-depth against a session/tenant mismatch).
   *  3. a fresh cached delegated token for (session, tenant, scope) ⇒ re-wrap with the stored on-behalf-of identity.
   *  4. else exchange the subject token for a delegated ARM token (real provider; tests override the seam). A
   *     Conditional-Access claims-challenge is re-thrown typed (surfaced, not swallowed, §3d). Success ⇒ cache +
   *     wrap in a branded `DelegatedUserCredential`.
   */
  async getDelegatedArmToken(sessionId: string, tenantId: string, principalUserId: string): Promise<DelegatedUserCredential> {
    if (!this.enabled()) {
      throw new OboError('obo-disabled', 'OBO is disabled on this deployment (AUTH_OBO_ENABLED off)');
    }
    const scope = ARM_DELEGATED_SCOPE;

    const subject = this.cache.getSubject(sessionId);
    if (!subject) {
      // No SSO subject token for this session — a local-password login has none; per-user Azure RBAC needs SSO.
      throw new OboError(
        'obo-no-subject-token',
        'no Azure sign-in for this session — sign in with Microsoft (SSO) to perform this action under your own Azure permissions',
      );
    }
    if (subject.tid !== tenantId) {
      // The session's SSO tenant must match the tenant the op is scoped to — never mint cross-tenant off a mismatch.
      throw new OboError(
        'obo-no-subject-token',
        'your Azure sign-in is for a different tenant than this resource — sign in to the correct tenant',
      );
    }

    if (subject.userId !== principalUserId) {
      // A delegated Azure token may be used ONLY by the person it belongs to. The subject is found by the API session id,
      // but on a gateway-authenticated request the person acting is the GATEWAY principal — and the browser may also
      // carry someone ELSE's API cookie. Without this check, user A (signed in through the gateway) with user B's
      // co-present cookie in the same tenant would start or stop a VM under B's Azure identity. Found in review of
      // decision D14 (round 5): the same class as switchActive and the audit actor — identity taken from the API
      // session while a different, authenticated person is the one acting. Refused BEFORE any cache hit or exchange.
      throw new OboError(
        'obo-no-subject-token',
        'the Microsoft sign-in in this browser belongs to someone else — sign in again as yourself to act under your own Azure permissions',
      );
    }

    const onBehalfOf = { userId: subject.userId, tid: subject.tid, oid: subject.oid };

    const cached = this.cache.getDelegated(sessionId, tenantId, scope);
    if (cached) {
      return makeDelegatedUserCredential({ token: cached.token, expiresAt: cached.expiresAt, onBehalfOf: cached.onBehalfOf });
    }

    // Exchange (real Entra provider in OboModule; mocked in unit tests). A typed OboError (claims-challenge / forbidden / exchange-failed) passes through; any
    // unexpected error is reduced to a sanitized obo-exchange-failed so no raw token/MSAL text ever leaks (§5.3).
    let result;
    try {
      result = await this.exchange.exchange({ subjectToken: subject.token, scope, tenantId });
    } catch (err) {
      if (err instanceof OboError) throw err;
      throw new OboError('obo-exchange-failed', 'the Azure authorization exchange failed — try again');
    }

    this.cache.putDelegated(sessionId, tenantId, scope, { token: result.token, expiresAt: result.expiresAt, onBehalfOf });
    return makeDelegatedUserCredential({ token: result.token, expiresAt: result.expiresAt, onBehalfOf });
  }
}
