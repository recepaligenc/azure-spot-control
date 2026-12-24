/**
 * The capability gate's decision logic (design §6a.2 / §6b.3). These pin the properties that make it a GATE rather
 * than a suggestion: it is total, it fails closed, and the two denial markers behave differently on purpose.
 */
import {
  preliminaryGate, decideAfterRecheck, gatePassedOnRetryGrant, permitMatchesBinding,
  type CapabilityBinding, type RecheckOutcome,
} from './capability-decision';
import type { CapabilityEvidence } from './capability-status';
import { TOGGLEABLE_CAPABILITIES } from '../../../../contracts/src/capability-intent';

const NOW = Date.parse('2026-07-27T12:00:00.000Z');
const fresh = new Date(NOW - 60_000);
const ancient = new Date(NOW - 400 * 24 * 3_600_000);

/** An account whose `power` is granted and intended — the baseline every case perturbs one field of. */
const ok = (over: Partial<CapabilityEvidence> = {}): CapabilityEvidence => ({
  capabilityIntent: Object.fromEntries(TOGGLEABLE_CAPABILITIES.map((k: string) => [k, true])),
  lastRoleOkAt: fresh,
  scopeRg: 'rg-1',
  ...over,
});

const binding: CapabilityBinding = {
  orgId: 'oA', accountId: 'acct-1', capability: 'power', credentialGeneration: 3, scope: '/subscriptions/s/rg/rg-1',
};

describe('preliminaryGate — recorded state only, TOTAL, fail-closed', () => {
  it('proceeds when the capability is intended and its grant is usable', () => {
    expect(preliminaryGate(ok(), 'power', NOW)).toBe('proceed');
  });

  it('refuses `disabled` when the admin turned it off — distinct from "no grant"', () => {
    // The distinction is the point: an operator who disabled something must not read "not granted" and go hunting
    // for an Azure permission that is already there (§6a.3).
    const ev = ok({ capabilityIntent: { power: false } });
    expect(preliminaryGate(ev, 'power', NOW)).toEqual({ refuse: 'disabled' });
  });

  it('refuses `missing` when there is no evidence at all', () => {
    expect(preliminaryGate(ok({ lastRoleOkAt: undefined, scopeRg: undefined }), 'power', NOW)).toEqual({ refuse: 'missing' });
  });

  it('refuses `unknown` on aged-out evidence — a stale grant is "re-verify", never "probably fine"', () => {
    expect(preliminaryGate(ok({ lastRoleOkAt: ancient }), 'power', NOW)).toEqual({ refuse: 'unknown' });
  });

  it('refuses a capability it does not model at all, rather than defaulting to allow', () => {
    // `introspect` is not in the surfaced set, so there is no row. A gate with no opinion must not be a green light.
    expect(preliminaryGate(ok(), 'introspect', NOW)).toEqual({ refuse: 'missing' });
  });

  describe('the two denial markers are NOT interchangeable', () => {
    it('a RUNTIME denial with a retry token proceeds — the token is its ordinary escape', () => {
      const ev = ok({ deniedAt: { power: fresh }, retryGrant: { power: { nonce: 'n1', at: fresh } } });
      expect(preliminaryGate(ev, 'power', NOW)).toBe('proceed');
      expect(gatePassedOnRetryGrant(ev, 'power', NOW)).toBe(true);
    });

    it('a RUNTIME denial WITHOUT a token refuses', () => {
      const ev = ok({ deniedAt: { power: fresh } });
      expect(preliminaryGate(ev, 'power', NOW)).toEqual({ refuse: 'denied' });
      expect(gatePassedOnRetryGrant(ev, 'power', NOW)).toBe(false);
    });

    it('a checkAccess denial refuses EVEN WITH a retry token — it clears only on a complete Allowed recheck', () => {
      // This is the one that would silently weaken the model if the two markers were conflated: a token must not
      // buy past an authoritative checkAccess NotAllowed (§15R).
      const ev = ok({ writeCheckDenied: { power: fresh }, retryGrant: { power: { nonce: 'n1', at: fresh } } });
      expect(preliminaryGate(ev, 'power', NOW)).toEqual({ refuse: 'denied' });
      expect(gatePassedOnRetryGrant(ev, 'power', NOW)).toBe(false);
    });
  });

  it('is TOTAL — every capability resolves to proceed or a named cause, never undefined', () => {
    const causes = new Set(['disabled', 'missing', 'partial', 'denied', 'unknown']);
    for (const k of TOGGLEABLE_CAPABILITIES) {
      const g = preliminaryGate(ok({ lastRoleOkAt: undefined, scopeRg: undefined }), k, NOW);
      expect(g === 'proceed' || causes.has((g as { refuse: string }).refuse)).toBe(true);
    }
  });
});

describe('decideAfterRecheck — the recheck may deny, but only a COMPLETE NotAllowed does', () => {
  const proceed = 'proceed' as const;

  it('a complete NotAllowed refuses, and does NOT consume the retry grant', () => {
    // The token buys a retry of the OPERATION; no operation was attempted, so spending it here would burn the
    // owner's one-shot escape on a check (§6b.3).
    const d = decideAfterRecheck(proceed, 'not-allowed', binding, true);
    expect(d).toEqual({ allowed: false, cause: 'denied' });
  });

  it.each<RecheckOutcome>(['allowed', 'skipped'])('proceeds on `%s` without needing a re-evaluation', (outcome) => {
    expect(decideAfterRecheck(proceed, outcome, binding, false).allowed).toBe(true);
  });

  it('an INCONCLUSIVE recheck must not read as a denial — an Azure hiccup is not a revocation', () => {
    // Collapsing "we could not tell" into "denied" is the §6a.3 failure: the operator cannot distinguish a
    // revoked permission from a timeout, and would go looking in the wrong place.
    const d = decideAfterRecheck(proceed, 'inconclusive', binding, false, proceed);
    expect(d.allowed).toBe(true);
  });

  it('an INCONCLUSIVE recheck FAILS CLOSED when the evidence it cleared was the only thing holding the gate open', () => {
    // The fail-open this closes: the gate passed on `writeCheckAt` alone, the inconclusive response cleared exactly
    // that marker (§15R/F3), and the old code still proceeded — deciding on evidence that no longer existed.
    const d = decideAfterRecheck(proceed, 'inconclusive', binding, false, { refuse: 'missing' });
    expect(d).toEqual({ allowed: false, cause: 'missing' });
  });

  it('an INCONCLUSIVE recheck with NO re-evaluation supplied fails closed, never open', () => {
    // A caller that forgets its obligation must not get a permit by omission.
    expect(decideAfterRecheck(proceed, 'inconclusive', binding, false)).toEqual({ allowed: false, cause: 'unknown' });
  });

  it('a refused gate stays refused whatever the recheck says', () => {
    expect(decideAfterRecheck({ refuse: 'disabled' }, 'allowed', binding, false)).toEqual({ allowed: false, cause: 'disabled' });
  });

  it('carries the retry-consumption flag through to the permit, so the service knows to spend the token', () => {
    const d = decideAfterRecheck(proceed, 'skipped', binding, true);
    expect(d.allowed && d.permit.consumesRetryGrant).toBe(true);
  });
});

describe('permitMatchesBinding — a permit may not outlive what it was issued against', () => {
  const permit = { binding, consumesRetryGrant: false };

  it('matches its own binding', () => {
    expect(permitMatchesBinding(permit, binding)).toBe(true);
  });

  it.each([
    ['a credential rotation', { credentialGeneration: 4 }],
    ['a scope change', { scope: '/subscriptions/s' }],
    ['another account', { accountId: 'acct-2' }],
    ['another org', { orgId: 'oB' }],
    ['another capability', { capability: 'create' as const }],
  ])('rejects after %s', (_label, delta) => {
    // Without this a permit issued before a rotation could stamp proof onto the NEW generation (§6a.2's fencing).
    expect(permitMatchesBinding(permit, { ...binding, ...delta })).toBe(false);
  });
});
