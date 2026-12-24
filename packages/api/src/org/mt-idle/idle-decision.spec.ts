import {
  decideVmIdle,
  defaultM9Policy,
  BOOT_GRACE_DEFAULT_MIN,
  SIGNAL_FRESHNESS_DEFAULT_SEC,
  type M9Facts,
  type M9Policy,
  type IdleSpotState,
} from './idle-decision';
import type { EffectiveDesired, Now } from '../../reconcile-shared/desired-state';
import type { WorkloadType } from '../../reconcile-shared/idle-policy';

const NOW_MS = 1_700_000_000_000;
const MIN = 60_000;

function now(epochMs = NOW_MS): Now {
  return { weekdayIso: 3, minutes: 600, epochMs, dateIso: '2023-11-14', holidays: new Set() };
}
function running(overrideActive = false): EffectiveDesired {
  return { desired: 'running', overrideActive, source: overrideActive ? 'override' : 'schedule' };
}
function facts(over: Partial<M9Facts> = {}): M9Facts {
  return {
    lastActiveAtMs: NOW_MS - 60 * MIN, // 60 min ago → idle by default thresholds
    trafficPresent: false,
    workload: 'interactive',
    signalSource: 'agent',
    idleSuppressedUntilMs: null,
    health: 'up',
    protectedJob: null,
    lastSignalReceivedAtMs: NOW_MS - 1 * MIN, // fresh
    lastBecameRunningAtMs: NOW_MS - 120 * MIN, // up for 2h → past boot grace
    ...over,
  };
}
function policy(over: Partial<M9Policy> = {}): M9Policy {
  return defaultM9Policy({ enabled: true, ...over });
}

describe('decideVmIdle — §3.0 spot/power-state guard (finding #4) runs FIRST', () => {
  const SPOT_SKIPS: Array<[IdleSpotState, string]> = [
    ['evicted-or-recovering', 'evicted-or-recovering'],
    ['capacity-blocked', 'capacity-blocked'],
    ['start-failing', 'start-failing'],
    ['off', 'not-running'],
  ];
  it.each(SPOT_SKIPS)(
    'a box in live state %s is NEVER idle-stopped (skip %s), even though intent=run + facts say idle',
    (spot, reason) => {
      const d = decideVmIdle(spot, running(), facts(), policy(), now());
      expect(d).toEqual({ idle: false, reason });
    },
  );

  it('the spot guard wins over policy-disabled (it is the FIRST precedence step)', () => {
    const d = decideVmIdle('capacity-blocked', running(), facts(), policy({ enabled: false }), now());
    expect(d).toEqual({ idle: false, reason: 'capacity-blocked' });
  });

  it('only a CLEAN running state continues to the policy/facts evaluation', () => {
    const d = decideVmIdle('running', running(), facts(), policy(), now());
    expect(d).toEqual({ idle: true, phase: 'stop', reason: 'idle-stop' });
  });
});

describe('decideVmIdle — existing intent/policy precedence preserved', () => {
  it('policy disabled → policy-disabled', () => {
    expect(decideVmIdle('running', running(), facts(), policy({ enabled: false }), now())).toEqual({
      idle: false,
      reason: 'policy-disabled',
    });
  });
  it('intent not running → not-running', () => {
    const stopped: EffectiveDesired = { desired: 'stopped', overrideActive: false, source: 'default' };
    expect(decideVmIdle('running', stopped, facts(), policy(), now())).toEqual({ idle: false, reason: 'not-running' });
  });
  it('active manual RUN override (no backstop) → manual-override', () => {
    expect(decideVmIdle('running', running(true), facts(), policy({ idleOverridesSticky: false }), now())).toEqual({
      idle: false,
      reason: 'manual-override',
    });
  });
  it('budget backstop ON → idle-stops even a manual RUN override', () => {
    expect(decideVmIdle('running', running(true), facts(), policy({ idleOverridesSticky: true }), now())).toEqual({
      idle: true,
      phase: 'stop',
      reason: 'idle-stop',
    });
  });
  it.each<WorkloadType>(['serving', 'k8s'])('does NOT idle-stop a %s box by default (workload not enabled)', (workload) => {
    expect(decideVmIdle('running', running(), facts({ workload }), policy(), now())).toEqual({
      idle: false,
      reason: 'workload-not-enabled',
    });
  });
  it('coarse signal ignored unless allowCoarse', () => {
    expect(decideVmIdle('running', running(), facts({ signalSource: 'coarse' }), policy(), now())).toEqual({
      idle: false,
      reason: 'coarse-signal-disallowed',
    });
  });
});

describe('decideVmIdle — boot-grace (anti-flap, finding #6)', () => {
  it('a freshly-woken box with an OLD lastActiveAtMs is boot-grace, NOT stopped', () => {
    // up for only 2 min, default boot grace 5 min — even though lastActiveAtMs is 60 min old
    const d = decideVmIdle(
      'running',
      running(),
      facts({ lastBecameRunningAtMs: NOW_MS - 2 * MIN }),
      policy(),
      now(),
    );
    expect(d).toEqual({ idle: false, reason: 'boot-grace' });
  });

  it('past boot grace BUT no fresh post-wake signal → unknown-activity (never stop on a pre-wake fact)', () => {
    // up 10 min (past boot grace), but the freshest signal predates the wake
    const becameRunning = NOW_MS - 10 * MIN;
    const d = decideVmIdle(
      'running',
      running(),
      facts({ lastBecameRunningAtMs: becameRunning, lastSignalReceivedAtMs: becameRunning - 1 * MIN }),
      policy(),
      now(),
    );
    expect(d).toEqual({ idle: false, reason: 'unknown-activity' });
  });

  it('past boot grace WITH a fresh post-wake signal → normal idle math resumes', () => {
    const becameRunning = NOW_MS - 10 * MIN;
    const d = decideVmIdle(
      'running',
      running(),
      facts({ lastBecameRunningAtMs: becameRunning, lastSignalReceivedAtMs: NOW_MS - 1 * MIN }),
      policy(),
      now(),
    );
    expect(d).toEqual({ idle: true, phase: 'stop', reason: 'idle-stop' });
  });
});

describe('decideVmIdle — suppressed (keep-awake fact input, round-2 #2)', () => {
  it('idleSuppressedUntilMs in the future → suppressed (before the threshold check)', () => {
    expect(
      decideVmIdle('running', running(), facts({ idleSuppressedUntilMs: NOW_MS + 30 * MIN }), policy(), now()),
    ).toEqual({ idle: false, reason: 'suppressed' });
  });
  it('an EXPIRED suppression is ignored → normal idle math resumes', () => {
    expect(
      decideVmIdle('running', running(), facts({ idleSuppressedUntilMs: NOW_MS - 1 * MIN }), policy(), now()),
    ).toEqual({ idle: true, phase: 'stop', reason: 'idle-stop' });
  });
});

describe('decideVmIdle — protected-job LEASE (finding #8)', () => {
  it('an ACTIVE, non-stale lease → active-workload (never stop)', () => {
    expect(
      decideVmIdle('running', running(), facts({ protectedJob: { active: true, leaseUntilMs: NOW_MS + 10 * MIN } }), policy(), now()),
    ).toEqual({ idle: false, reason: 'active-workload' });
  });
  it('an EXPIRED lease is ignored (fail-open) → a crashed agent cannot pin a box forever', () => {
    expect(
      decideVmIdle('running', running(), facts({ protectedJob: { active: true, leaseUntilMs: NOW_MS - 1 * MIN } }), policy(), now()),
    ).toEqual({ idle: true, phase: 'stop', reason: 'idle-stop' });
  });
  it('an inactive lease is ignored', () => {
    expect(
      decideVmIdle('running', running(), facts({ protectedJob: { active: false, leaseUntilMs: NOW_MS + 10 * MIN } }), policy(), now()),
    ).toEqual({ idle: true, phase: 'stop', reason: 'idle-stop' });
  });
});

describe('decideVmIdle — serving/k8s health AGREEMENT (round-2 #3, finding #8)', () => {
  const enabled = policy({ enabledWorkloads: new Set<WorkloadType>(['interactive', 'serving', 'k8s']) });
  it.each<WorkloadType>(['serving', 'k8s'])(
    'a %s box that is health:down is NEVER idle-stopped (a health problem, not idle)',
    (workload) => {
      const d = decideVmIdle('running', running(), facts({ workload, health: 'down', trafficPresent: false }), enabled, now());
      expect(d).toEqual({ idle: false, reason: 'active-workload' });
    },
  );
  it.each<WorkloadType>(['serving', 'k8s'])('a %s box that is health:unknown is NEVER idle-stopped', (workload) => {
    const d = decideVmIdle('running', running(), facts({ workload, health: 'unknown', trafficPresent: false }), enabled, now());
    expect(d).toEqual({ idle: false, reason: 'active-workload' });
  });
  it('a serving box that is healthy-but-quiet (health:up, no traffic) past threshold → idle-stop', () => {
    const d = decideVmIdle('running', running(), facts({ workload: 'serving', health: 'up', trafficPresent: false }), enabled, now());
    expect(d).toEqual({ idle: true, phase: 'stop', reason: 'idle-stop' });
  });
  it('a serving box WITH traffic → active-workload (traffic, not human-absence)', () => {
    const d = decideVmIdle('running', running(), facts({ workload: 'serving', health: 'up', trafficPresent: true }), enabled, now());
    expect(d).toEqual({ idle: false, reason: 'active-workload' });
  });
  it('interactive health:unknown does NOT block a stop (health only gates serving/k8s)', () => {
    const d = decideVmIdle('running', running(), facts({ workload: 'interactive', health: 'unknown' }), policy(), now());
    expect(d).toEqual({ idle: true, phase: 'stop', reason: 'idle-stop' });
  });
});

describe('decideVmIdle — signal freshness & fail-open (finding #7/#8)', () => {
  it('a STALE lastActiveAtMs (older than freshness) does NOT justify a stop → signal-stale', () => {
    // freshest signal received 30 min ago, default freshness 15 min → stale
    const d = decideVmIdle('running', running(), facts({ lastSignalReceivedAtMs: NOW_MS - 30 * MIN }), policy(), now());
    expect(d).toEqual({ idle: false, reason: 'signal-stale' });
  });
  it('a stale trafficPresent:true does NOT pin a box up forever (treated false, then signal-stale)', () => {
    const d = decideVmIdle(
      'running',
      running(),
      facts({ trafficPresent: true, lastSignalReceivedAtMs: NOW_MS - 30 * MIN }),
      policy(),
      now(),
    );
    expect(d).toEqual({ idle: false, reason: 'signal-stale' });
  });
  it('no activity data at all → unknown-activity (fail-open, never idle)', () => {
    expect(decideVmIdle('running', running(), facts({ lastActiveAtMs: null }), policy(), now())).toEqual({
      idle: false,
      reason: 'unknown-activity',
    });
  });
  it('signalSource:none → unknown-activity (fail-open)', () => {
    expect(
      decideVmIdle('running', running(), facts({ signalSource: 'none', lastActiveAtMs: null }), policy(), now()),
    ).toEqual({ idle: false, reason: 'unknown-activity' });
  });
});

describe('decideVmIdle — threshold / grace / stop transitions', () => {
  it('within threshold → within-threshold', () => {
    expect(decideVmIdle('running', running(), facts({ lastActiveAtMs: NOW_MS - 10 * MIN }), policy(), now())).toEqual({
      idle: false,
      reason: 'within-threshold',
    });
  });
  it('between threshold and threshold+grace → grace with a derived stopAt', () => {
    const lastActiveAtMs = NOW_MS - 32 * MIN; // threshold 30 + grace 5
    expect(decideVmIdle('running', running(), facts({ lastActiveAtMs }), policy(), now())).toEqual({
      idle: true,
      phase: 'grace',
      reason: 'idle-grace',
      stopAtMs: lastActiveAtMs + 30 * MIN + 5 * MIN,
    });
  });
  it('exactly AT the threshold → grace begins', () => {
    const lastActiveAtMs = NOW_MS - 30 * MIN;
    expect(decideVmIdle('running', running(), facts({ lastActiveAtMs }), policy(), now())).toMatchObject({
      idle: true,
      phase: 'grace',
    });
  });
  it('past threshold+grace → stop', () => {
    expect(decideVmIdle('running', running(), facts({ lastActiveAtMs: NOW_MS - 40 * MIN }), policy(), now())).toEqual({
      idle: true,
      phase: 'stop',
      reason: 'idle-stop',
    });
  });
});

describe('defaultM9Policy', () => {
  it('ships the normative launch defaults (disabled, interactive-only, agent-only, boot/freshness pinned)', () => {
    const p = defaultM9Policy();
    expect(p.enabled).toBe(false);
    expect(p.allowCoarse).toBe(false);
    expect(p.idleOverridesSticky).toBe(false);
    expect([...p.enabledWorkloads]).toEqual(['interactive']);
    expect(p.bootGraceMin).toBe(BOOT_GRACE_DEFAULT_MIN);
    expect(p.signalFreshnessSec).toBe(SIGNAL_FRESHNESS_DEFAULT_SEC);
  });
});
