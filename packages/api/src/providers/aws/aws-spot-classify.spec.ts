/**
 * Pure-domain spec for the AWS spot-lifecycle classifier (design §4.1; DOMAIN §4). PROVES the CARDINAL rule:
 * `evicted` ONLY with POSITIVE interruption evidence + a spot box + actually stopped; a bare stop is NEVER evicted;
 * a Rebalance Recommendation is NOT an eviction; attribution fails closed without CloudTrail. No I/O (§3.7).
 */
import {
  classifyAwsLifecycle,
  isSpotInterruptionReason,
  normalizeEc2PowerState,
  type NormalizedAwsLifecycle,
} from './aws-spot-classify';

const ev = (over: Partial<NormalizedAwsLifecycle>): NormalizedAwsLifecycle => ({
  ec2State: 'stopped',
  interruptionReason: null,
  callerKind: 'unknown',
  instanceLifecycle: 'spot',
  livePowerState: 'deallocated',
  ...over,
});

describe('aws-spot-classify — map an AWS lifecycle fact to a DISTINCT LifecycleKind (never collapse)', () => {
  it('emits `evicted` ONLY with positive interruption evidence + spot + actually-deallocated (CARDINAL)', () => {
    expect(
      classifyAwsLifecycle(ev({ interruptionReason: 'spot-interruption-warning', instanceLifecycle: 'spot', livePowerState: 'deallocated' })),
    ).toBe('evicted');
  });

  it('does NOT emit `evicted` for a bare stop with NO interruption reason — degrades to unknown-platform-deallocate', () => {
    expect(classifyAwsLifecycle(ev({ interruptionReason: null, callerKind: 'unknown' }))).toBe(
      'unknown-platform-deallocate',
    );
  });

  it('does NOT emit `evicted` for a Rebalance Recommendation (advisory risk, not an interruption)', () => {
    expect(classifyAwsLifecycle(ev({ interruptionReason: 'rebalance-recommendation' }))).toBe(
      'unknown-platform-deallocate',
    );
    expect(isSpotInterruptionReason('rebalance-recommendation')).toBe(false);
  });

  it('does NOT emit `evicted` when the interruption reason is present but the box is NOT spot (re-gated)', () => {
    expect(
      classifyAwsLifecycle(ev({ interruptionReason: 'spot-interruption-warning', instanceLifecycle: 'regular' })),
    ).toBe('unknown-platform-deallocate');
  });

  it('does NOT emit `evicted` when the interruption is present but the live state is NOT deallocated', () => {
    expect(
      classifyAwsLifecycle(ev({ interruptionReason: 'spot-interruption-warning', livePowerState: 'running' })),
    ).toBe('unknown-platform-deallocate');
  });

  it('splits a stop by caller: tool-sp → tool-stopped, customer → externally-stopped (from CloudTrail)', () => {
    expect(classifyAwsLifecycle(ev({ callerKind: 'tool-sp' }))).toBe('tool-stopped');
    expect(classifyAwsLifecycle(ev({ callerKind: 'customer' }))).toBe('externally-stopped');
  });

  it('FAILS CLOSED without CloudTrail: an unattributed stop is unknown-platform-deallocate, never externally-stopped', () => {
    expect(classifyAwsLifecycle(ev({ callerKind: 'unknown' }))).toBe('unknown-platform-deallocate');
  });

  it('classifies terminate → deleted and start → started', () => {
    expect(classifyAwsLifecycle(ev({ ec2State: 'terminated' }))).toBe('deleted');
    expect(classifyAwsLifecycle(ev({ ec2State: 'running' }))).toBe('started');
  });

  it('falls through to `unknown` on an unrecognized state (surfaced, never silently dropped)', () => {
    expect(classifyAwsLifecycle(ev({ ec2State: 'shutting-down' }))).toBe('unknown');
    expect(classifyAwsLifecycle(ev({ ec2State: 'weird' }))).toBe('unknown');
  });

  it('normalizeEc2PowerState maps EC2 states to canonical (stopped → deallocated, the scale-to-zero state)', () => {
    expect(normalizeEc2PowerState('running')).toBe('running');
    expect(normalizeEc2PowerState('stopped')).toBe('deallocated');
    expect(normalizeEc2PowerState('stopping')).toBe('stopping');
    expect(normalizeEc2PowerState('pending')).toBe('starting');
    expect(normalizeEc2PowerState('terminated')).toBe('unknown');
    expect(normalizeEc2PowerState(null)).toBe('unknown');
  });

  it('only the confirmed interruption strings count as preemption (the build-gate allowlist, GATE-B Q1)', () => {
    expect(isSpotInterruptionReason('spot-interruption-warning')).toBe(true);
    expect(isSpotInterruptionReason('SPOT-INTERRUPTION')).toBe(true); // case-insensitive
    expect(isSpotInterruptionReason('maintenance')).toBe(false);
    expect(isSpotInterruptionReason(null)).toBe(false);
    expect(isSpotInterruptionReason('')).toBe(false);
  });
});
