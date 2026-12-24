/**
 * The ACCOUNT-REGISTRATION seam (design §2.1 / §8) — the narrow boundary M7 uses to write the registered,
 * secret-less account on completion. It is its OWN injected port (NOT a direct `MongoAccountsRepo` call) because
 * the real account write needs the additive `AccountDoc` v2 fields (`provider`, `accountScopeId`, `grantedTier`,
 * `capabilityFlags`, per-cloud `wifConfig`) the design §2.1 lists as the bounded M7.0 migration — which is
 * **DEFERRED** out of this SAFE slice (a separate follow-up). So the onboarding flow stands ALONE behind this seam:
 * the bind FSM + permission check + the computed `OnboardedAccountV1` all work and are fully tested with the port
 * MOCKED; binding the real repo (after the v2 migration lands) is a one-line module swap, no service change.
 */
import type { OnboardingProvider, OnboardingTier, WifConfigV1 } from '../../../../contracts/src/m7-onboarding';
import type { OrgContext } from '../org.service';

/** The non-secret descriptor M7 hands the registration seam — NEVER a credential (A9). */
export interface RegisterAccountSpec {
  provider: OnboardingProvider;
  accountScopeId: string; // subscriptionId | aws account id | gcp project id
  source: 'wif' | 'sp-cert' | 'sp-secret';
  grantedTier: OnboardingTier;
  wifConfig: WifConfigV1;
  accountState: 'verified' | 'needs-attention';
}

/** The non-secret identity + current tier of an already-registered account (the grant/check/offboard routes read it). */
export interface RegisteredAccountIdentity {
  provider: OnboardingProvider;
  accountScopeId: string;
  grantedTier: OnboardingTier;
  /**
   * The account's CURRENT usability state — `grant()` reads it so a NON-advancing unverified change preserves the
   * prior state instead of falsely promoting a never-proven `needs-attention` account to `verified` (A6: a tier
   * may only become usable once its perms are actually confirmed — codex round-3).
   */
  accountState: 'verified' | 'needs-attention';
  wifConfig: WifConfigV1;
}

export interface AccountRegistrationPort {
  /** Write (idempotently) the registered account in the caller's org → the new accountId. Mocked in tests. */
  register(ctx: OrgContext, spec: RegisterAccountSpec): Promise<{ accountId: string }>;
  /**
   * Resolve an already-registered account's non-secret identity + current tier WITHIN the caller's org — a
   * cross-org / unknown id is NOT FOUND (null), never leaked (multi-tenant 404). Mocked in tests; the real read
   * (v2 AccountDoc) is the deferred follow-up. The grant/permission-check/offboard routes resolve from this, NEVER
   * from request input (so a tier escalation can't be forged — A6).
   */
  loadIdentity(ctx: OrgContext, accountId: string): Promise<RegisteredAccountIdentity | null>;
  /** Mark an account revoked vendor-side (offboard) — idempotent. Mocked in tests. */
  markRevoked(ctx: OrgContext, accountId: string): Promise<void>;
  /** Change the effective granted tier on an already-registered account (graduated grant) — idempotent. */
  setGrantedTier(ctx: OrgContext, accountId: string, tier: OnboardingTier, accountState: 'verified' | 'needs-attention'): Promise<void>;
}

export const ACCOUNT_REGISTRATION = Symbol('ACCOUNT_REGISTRATION');

/**
 * The DEFAULT binding — throws `not wired (deferred: AccountDoc v2 migration)`. Honest per the brief: the
 * account-write is a separate follow-up gated on the additive v2 migration; until that lands the production
 * binding refuses rather than writing into the Azure-shaped current `AccountDoc`. Unit tests inject a mock; the
 * onboarding flow + result shape are fully exercised regardless.
 */
export class DeferredAccountRegistration implements AccountRegistrationPort {
  private fail(op: string): never {
    throw new Error(`account registration '${op}' is not wired (deferred follow-up: the additive AccountDoc v2 migration, design §2.1 / M7.0)`);
  }
  register(): Promise<{ accountId: string }> {
    return this.fail('register');
  }
  loadIdentity(): Promise<RegisteredAccountIdentity | null> {
    return this.fail('loadIdentity');
  }
  markRevoked(): Promise<void> {
    return this.fail('markRevoked');
  }
  setGrantedTier(): Promise<void> {
    return this.fail('setGrantedTier');
  }
}
