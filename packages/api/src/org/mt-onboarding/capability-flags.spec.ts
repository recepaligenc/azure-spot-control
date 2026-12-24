import { capabilityFlagsForTier, effectiveCapabilityFlags, tierForCapability, tierSatisfies} from './capability-flags';

describe('capabilityFlagsForTier — the RBAC gate derived from the GRANTED tier (design §4.0, A6)', () => {
  it('readonly grants read+cost but NEVER power/activate', () => {
    expect(capabilityFlagsForTier('readonly')).toEqual({ canRead: true, canCost: true, canPower: false, canActivate: false, canRunCommand: true });
  });

  it('power adds canPower but NOT canActivate', () => {
    expect(capabilityFlagsForTier('power')).toEqual({ canRead: true, canCost: true, canPower: true, canActivate: false, canRunCommand: true });
  });

  it('activator is the full additive ladder (read+cost+power+activate)', () => {
    expect(capabilityFlagsForTier('activator')).toEqual({ canRead: true, canCost: true, canPower: true, canActivate: true, canRunCommand: true });
  });
});

describe('tierSatisfies — the additive ladder (a higher grant satisfies a lower need)', () => {
  it('activator satisfies power and readonly', () => {
    expect(tierSatisfies('activator', 'power')).toBe(true);
    expect(tierSatisfies('activator', 'readonly')).toBe(true);
  });

  it('readonly does NOT satisfy power (the escalation guard)', () => {
    expect(tierSatisfies('readonly', 'power')).toBe(false);
    expect(tierSatisfies('readonly', 'activator')).toBe(false);
  });

  it('a tier satisfies itself', () => {
    expect(tierSatisfies('power', 'power')).toBe(true);
  });
});

describe('tierForCapability — which tier a consumer must re-check before a cloud call (A6)', () => {
  it('maps canPower→power and canActivate→activator', () => {
    expect(tierForCapability('canPower')).toBe('power');
    expect(tierForCapability('canActivate')).toBe('activator');
  });
});

describe('effectiveCapabilityFlags — NO silent auto-downgrade (design §6 / A6)', () => {
  it('a VERIFIED account gets the full ladder for its granted tier', () => {
    expect(effectiveCapabilityFlags('activator', 'verified')).toEqual({ canRead: true, canCost: true, canPower: true, canActivate: true, canRunCommand: true });
    expect(effectiveCapabilityFlags('power', 'verified')).toEqual({ canRead: true, canCost: true, canPower: true, canActivate: false, canRunCommand: true });
  });

  it('a NEEDS-ATTENTION account is NOT usable at its requested power/activator tier — flags stay false until accepted', () => {
    // a partial 'power' install must NOT silently become usable, and must NOT silently downgrade to a granted 'readonly'
    expect(effectiveCapabilityFlags('power', 'needs-attention')).toEqual({ canRead: true, canCost: true, canPower: false, canActivate: false, canRunCommand: false });
    expect(effectiveCapabilityFlags('activator', 'needs-attention')).toEqual({ canRead: true, canCost: true, canPower: false, canActivate: false, canRunCommand: false });
  });

  it('read+cost stay available on a needs-attention account (every onboarded account can at least read)', () => {
    expect(effectiveCapabilityFlags('readonly', 'needs-attention')).toEqual({ canRead: true, canCost: true, canPower: false, canActivate: false, canRunCommand: false });
  });
});
