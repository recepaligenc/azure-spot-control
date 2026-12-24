import {
  decideIdle,
  defaultIdlePolicy,
  type IdleFacts,
  type IdlePolicy,
  type WorkloadType,
} from './idle-policy';
import type { EffectiveDesired, Now } from './desired-state';

const NOW_MS = 1_700_000_000_000;
const MIN = 60_000;

function now(epochMs = NOW_MS): Now {
  return { weekdayIso: 3, minutes: 600, epochMs, dateIso: '2023-11-14', holidays: new Set() };
}

function running(overrideActive = false): EffectiveDesired {
  return { desired: 'running', overrideActive, source: overrideActive ? 'override' : 'schedule' };
}

function facts(over: Partial<IdleFacts> = {}): IdleFacts {
  return {
    lastActiveAtMs: NOW_MS - 60 * MIN, // 60 min ago = idle by default thresholds
    trafficPresent: false,
    protectedJobRunning: false,
    workload: 'interactive',
    signalSource: 'agent',
    ...over,
  };
}

function policy(over: Partial<IdlePolicy> = {}): IdlePolicy {
  return defaultIdlePolicy({ enabled: true, ...over });
}

describe('decideIdle', () => {
  it('returns not-idle when the policy is disabled', () => {
    const d = decideIdle(running(), facts(), policy({ enabled: false }), now());
    expect(d).toEqual({ idle: false, reason: 'policy-disabled' });
  });

  it('returns not-idle when intent is not running (nothing to scale down)', () => {
    const stopped: EffectiveDesired = { desired: 'stopped', overrideActive: false, source: 'default' };
    expect(decideIdle(stopped, facts(), policy(), now())).toEqual({ idle: false, reason: 'not-running' });
  });

  it('respects an active manual RUN override (no backstop)', () => {
    const d = decideIdle(running(true), facts(), policy({ idleOverridesSticky: false }), now());
    expect(d).toEqual({ idle: false, reason: 'manual-override' });
  });

  it('idle-stops even a manual RUN override when the budget backstop is on', () => {
    const d = decideIdle(running(true), facts(), policy({ idleOverridesSticky: true }), now());
    expect(d).toEqual({ idle: true, phase: 'stop', reason: 'idle-stop' });
  });

  it.each<WorkloadType>(['serving', 'k8s'])(
    'does NOT idle-stop a %s box by default (workload not enabled)',
    (workload) => {
      const d = decideIdle(running(), facts({ workload }), policy(), now());
      expect(d).toEqual({ idle: false, reason: 'workload-not-enabled' });
    },
  );

  it('idle-stops a serving box when it is explicitly enabled', () => {
    const d = decideIdle(
      running(),
      facts({ workload: 'serving' }),
      policy({ enabledWorkloads: new Set<WorkloadType>(['interactive', 'serving']) }),
      now(),
    );
    expect(d).toEqual({ idle: true, phase: 'stop', reason: 'idle-stop' });
  });

  it('returns not-idle when traffic is present', () => {
    expect(decideIdle(running(), facts({ trafficPresent: true }), policy(), now())).toEqual({
      idle: false,
      reason: 'active-workload',
    });
  });

  it('returns not-idle when a protected job is running', () => {
    expect(decideIdle(running(), facts({ protectedJobRunning: true }), policy(), now())).toEqual({
      idle: false,
      reason: 'active-workload',
    });
  });

  it('fails OPEN when activity is unknown (no agent / no data)', () => {
    expect(decideIdle(running(), facts({ lastActiveAtMs: null }), policy(), now())).toEqual({
      idle: false,
      reason: 'unknown-activity',
    });
  });

  it('ignores a coarse (agentless) signal unless explicitly allowed', () => {
    expect(decideIdle(running(), facts({ signalSource: 'coarse' }), policy(), now())).toEqual({
      idle: false,
      reason: 'coarse-signal-disallowed',
    });
  });

  it('acts on a coarse signal when allowCoarse is set', () => {
    const d = decideIdle(running(), facts({ signalSource: 'coarse' }), policy({ allowCoarse: true }), now());
    expect(d).toEqual({ idle: true, phase: 'stop', reason: 'idle-stop' });
  });

  it('returns not-idle within the idle threshold', () => {
    // active 10 min ago, threshold 30 → still active
    const d = decideIdle(running(), facts({ lastActiveAtMs: NOW_MS - 10 * MIN }), policy(), now());
    expect(d).toEqual({ idle: false, reason: 'within-threshold' });
  });

  it('enters the GRACE window between threshold and threshold+grace', () => {
    // threshold 30 + grace 5; active 32 min ago → in grace
    const lastActiveAtMs = NOW_MS - 32 * MIN;
    const d = decideIdle(running(), facts({ lastActiveAtMs }), policy(), now());
    expect(d).toEqual({
      idle: true,
      phase: 'grace',
      reason: 'idle-grace',
      stopAtMs: lastActiveAtMs + 30 * MIN + 5 * MIN,
    });
  });

  it('STOPS past threshold+grace', () => {
    // active 40 min ago, threshold 30 + grace 5 = 35 → past grace
    const d = decideIdle(running(), facts({ lastActiveAtMs: NOW_MS - 40 * MIN }), policy(), now());
    expect(d).toEqual({ idle: true, phase: 'stop', reason: 'idle-stop' });
  });

  it('boundary: exactly AT the threshold is no longer "within" → grace begins', () => {
    const lastActiveAtMs = NOW_MS - 30 * MIN; // idleForMs == thresholdMs
    const d = decideIdle(running(), facts({ lastActiveAtMs }), policy(), now());
    expect(d).toMatchObject({ idle: true, phase: 'grace' });
  });

  it('computes stopAt = lastActive + threshold + grace', () => {
    const lastActiveAtMs = NOW_MS - 31 * MIN;
    const d = decideIdle(
      running(),
      facts({ lastActiveAtMs }),
      policy({ idleThresholdMin: 30, graceMin: 5 }),
      now(),
    );
    expect(d).toMatchObject({ idle: true, phase: 'grace', stopAtMs: lastActiveAtMs + 35 * MIN });
  });
});

describe('defaultIdlePolicy', () => {
  it('is disabled and interactive-only and agent-only by default (safe)', () => {
    const p = defaultIdlePolicy();
    expect(p.enabled).toBe(false);
    expect(p.allowCoarse).toBe(false);
    expect(p.idleOverridesSticky).toBe(false);
    expect([...p.enabledWorkloads]).toEqual(['interactive']);
  });

  it('applies overrides', () => {
    const p = defaultIdlePolicy({ enabled: true, idleThresholdMin: 15 });
    expect(p.enabled).toBe(true);
    expect(p.idleThresholdMin).toBe(15);
  });
});
