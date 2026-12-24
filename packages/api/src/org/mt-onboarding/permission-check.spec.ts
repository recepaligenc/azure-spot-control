import { classifyPermissionCheck, isVerifiable, type ProbeResult } from './permission-check';
import { expectedActions } from './role-catalog';

/** Build a probe that grants EXACTLY the golden set for a (provider, tier) — the conformant baseline. */
function exactProbe(provider: 'aws' | 'gcp' | 'azure', tier: 'readonly' | 'power' | 'activator'): ProbeResult {
  const acts = expectedActions(provider, tier);
  return { transientError: false, presentActions: acts, grantedPolicyActions: acts };
}

describe('classifyPermissionCheck — the two-axis classifier (design §4.5, A5 / codex HIGH-4)', () => {
  it('ok — every least-priv action present AND the policy conforms to the golden digest', () => {
    const r = classifyPermissionCheck('aws', 'power', exactProbe('aws', 'power'));
    expect(r.status).toBe('ok');
    expect(r.missing).toEqual([]);
    expect(r.excess).toEqual([]);
    expect(isVerifiable(r)).toBe(true);
  });

  it('insufficient — a missing least-priv action is reported with the PRECISE missing list (partial install)', () => {
    const acts = expectedActions('aws', 'power');
    const probe: ProbeResult = { transientError: false, presentActions: acts.filter((a) => a !== 'ec2:StartInstances'), grantedPolicyActions: acts };
    const r = classifyPermissionCheck('aws', 'power', probe);
    expect(r.status).toBe('insufficient');
    expect(r.missing).toContain('ec2:StartInstances');
    expect(isVerifiable(r)).toBe(false);
  });

  it('excessive — a forbidden action in the GRANTED policy is flagged (A5: over-privilege caught, not accepted)', () => {
    const acts = expectedActions('aws', 'power');
    const probe: ProbeResult = {
      transientError: false,
      presentActions: acts,
      grantedPolicyActions: [...acts, 'ec2:TerminateInstances'],
    };
    const r = classifyPermissionCheck('aws', 'power', probe);
    expect(r.status).toBe('excessive');
    expect(r.excess).toContain('ec2:TerminateInstances');
    expect(isVerifiable(r)).toBe(false);
  });

  it('excessive — an unrelated extra (non-golden) action is also excess', () => {
    const acts = expectedActions('gcp', 'readonly');
    const probe: ProbeResult = { transientError: false, presentActions: acts, grantedPolicyActions: [...acts, 'compute.instances.setMachineType'] };
    const r = classifyPermissionCheck('gcp', 'readonly', probe);
    expect(r.status).toBe('excessive');
    expect(r.excess).toContain('compute.instances.setMachineType');
  });

  it('conformance-unverifiable — sufficient but the effective policy is NOT readable → NOT a false ok (HIGH-4)', () => {
    const acts = expectedActions('azure', 'readonly');
    const probe: ProbeResult = { transientError: false, presentActions: acts, grantedPolicyActions: null };
    const r = classifyPermissionCheck('azure', 'readonly', probe);
    expect(r.status).toBe('conformance-unverifiable');
    expect(isVerifiable(r)).toBe(false); // never auto-verified when excess can't be ruled out
  });

  it('unavailable — a transient probe error is NEVER collapsed into insufficient (DOMAIN §4 anti-collapse)', () => {
    const probe: ProbeResult = { transientError: true, presentActions: [], grantedPolicyActions: null };
    const r = classifyPermissionCheck('aws', 'power', probe);
    expect(r.status).toBe('unavailable');
    expect(r.missing).toEqual([]); // a transient error must NOT masquerade as a real grant gap
  });

  it('insufficient takes precedence over excessive (a partial install is the actionable finding first)', () => {
    const acts = expectedActions('aws', 'power');
    const probe: ProbeResult = {
      transientError: false,
      presentActions: acts.filter((a) => a !== 'ec2:StopInstances'),
      grantedPolicyActions: [...acts, 'ec2:TerminateInstances'],
    };
    const r = classifyPermissionCheck('aws', 'power', probe);
    expect(r.status).toBe('insufficient');
  });
});
