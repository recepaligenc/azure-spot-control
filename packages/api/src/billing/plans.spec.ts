import { PLAN_CATALOG_V1 } from '@idlezero/contracts';
import { PLAN_CATALOG, entitlementFor, requireEntitlement, checkLimit, smallestTierFor, canDowngradeTo, isPlanTier } from './plans';

describe('billing/plans — the entitlement catalog (pure)', () => {
  it('the catalog matches the confirmed GATE-A bands', () => {
    expect(PLAN_CATALOG.free).toMatchObject({ maxServers: 1, maxUsers: 2, paid: false });
    expect(PLAN_CATALOG.standard).toMatchObject({ maxServers: 5, maxUsers: 10, paid: true });
    expect(PLAN_CATALOG.professional).toMatchObject({ maxServers: 10, maxUsers: 25, paid: true });
    expect(PLAN_CATALOG.enterprise).toMatchObject({ maxServers: Infinity, maxUsers: Infinity, paid: true });
  });

  it('entitlementFor fails CLOSED to Free on an unknown/blank tier', () => {
    expect(entitlementFor('enterprise')).toEqual({ maxServers: Infinity, maxUsers: Infinity });
    expect(entitlementFor('bogus')).toEqual({ maxServers: 1, maxUsers: 2 });
    expect(entitlementFor(null)).toEqual({ maxServers: 1, maxUsers: 2 });
    expect(entitlementFor(undefined)).toEqual({ maxServers: 1, maxUsers: 2 });
  });

  describe('checkLimit — the server/user gate', () => {
    it('Free allows the 1st server, blocks the 2nd', () => {
      expect(checkLimit('free', 'servers', 0)).toMatchObject({ allowed: true, limit: 1, remaining: 1 });
      expect(checkLimit('free', 'servers', 1)).toMatchObject({ allowed: false, remaining: 0 });
    });
    it('Standard allows up to 5 servers / 10 users', () => {
      expect(checkLimit('standard', 'servers', 4)).toMatchObject({ allowed: true, remaining: 1 });
      expect(checkLimit('standard', 'servers', 5)).toMatchObject({ allowed: false });
      expect(checkLimit('standard', 'users', 9)).toMatchObject({ allowed: true });
      expect(checkLimit('standard', 'users', 10)).toMatchObject({ allowed: false });
    });
    it('Enterprise is unlimited', () => {
      expect(checkLimit('enterprise', 'servers', 9999)).toMatchObject({ allowed: true, limit: Infinity, remaining: Infinity });
    });
    it('defends against a negative/NaN current (treated as 0) and a multi-count request', () => {
      expect(checkLimit('standard', 'servers', -5)).toMatchObject({ allowed: true, current: 0 });
      expect(checkLimit('standard', 'servers', NaN as unknown as number)).toMatchObject({ current: 0 });
      expect(checkLimit('standard', 'servers', 4, 2)).toMatchObject({ allowed: false }); // 4+2 > 5
    });
  });

  describe('smallestTierFor / canDowngradeTo', () => {
    it('picks the cheapest tier that fits both dimensions', () => {
      expect(smallestTierFor(1, 1)).toBe('free');
      expect(smallestTierFor(3, 2)).toBe('standard');
      expect(smallestTierFor(1, 20)).toBe('professional'); // 1 server but 20 users needs Pro
      expect(smallestTierFor(50, 50)).toBe('enterprise');
    });
    it('blocks a downgrade the org would exceed; allows one it fits', () => {
      expect(canDowngradeTo('free', 1, 2)).toBe(true);
      expect(canDowngradeTo('free', 2, 1)).toBe(false); // 2 servers won't fit Free's 1
      expect(canDowngradeTo('standard', 5, 10)).toBe(true);
      expect(canDowngradeTo('standard', 6, 10)).toBe(false);
    });
  });

  it('isPlanTier narrows correctly', () => {
    expect(isPlanTier('free')).toBe(true);
    expect(isPlanTier('platinum')).toBe(false);
  });

  it('requireEntitlement THROWS on a corrupt stored tier (never silently masks a paid org as Free)', () => {
    expect(requireEntitlement('professional')).toEqual({ maxServers: 10, maxUsers: 25 });
    expect(() => requireEntitlement('profesional' as never)).toThrow(/corrupt plan tier/);
    expect(() => requireEntitlement(undefined as never)).toThrow(/corrupt plan tier/);
  });

  it('smallestTierFor / canDowngradeTo normalize negative/NaN counts (corrupt usage → 0)', () => {
    expect(smallestTierFor(-5, NaN as unknown as number)).toBe('free');
    expect(canDowngradeTo('free', -1, 0)).toBe(true); // corrupt -1 servers → 0, fits Free
  });

  // §4.0 cross-artifact capability parity: the wire-safe catalog the UI SHOWS (contracts
  // PLAN_CATALOG_V1, null = unlimited) must never drift from the catalog that ENFORCES
  // (this package's PLAN_CATALOG, Infinity = unlimited). A pricing claim on screen that the
  // entitlement gate doesn't fulfill is the exact drift this pin exists to fail on.
  it('contracts PLAN_CATALOG_V1 (shown) matches the domain PLAN_CATALOG (enforced), tier by tier', () => {
    expect(Object.keys(PLAN_CATALOG_V1).sort()).toEqual(Object.keys(PLAN_CATALOG).sort());
    for (const tier of Object.keys(PLAN_CATALOG) as (keyof typeof PLAN_CATALOG)[]) {
      const domain = PLAN_CATALOG[tier];
      const wire = PLAN_CATALOG_V1[tier];
      expect(wire.label).toBe(domain.label);
      expect(wire.paid).toBe(domain.paid);
      expect(wire.maxServers).toBe(domain.maxServers === Infinity ? null : domain.maxServers);
      expect(wire.maxUsers).toBe(domain.maxUsers === Infinity ? null : domain.maxUsers);
    }
  });
});
