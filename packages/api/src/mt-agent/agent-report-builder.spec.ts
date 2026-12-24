import {
  buildIdleReport,
  clampTtlSec,
  PROTECTED_JOB_MAX_TTL_SEC,
  type AgentProbeSample,
} from '../../../contracts/src/m9-1-devbox-agent';

const NOW = 1_700_000_000_000;

function sample(overrides: Partial<AgentProbeSample> = {}): AgentProbeSample {
  return {
    lastSessionInputMs: null,
    liveConnections: 0,
    servingRequestRatePerMin: null,
    healthProbe: 'unknown',
    protectedJobProbe: null,
    allowlistVersion: null,
    workloadObserved: null,
    nowMs: NOW,
    ...overrides,
  };
}

describe('buildIdleReport (§3.0 — the pure, conservative-by-construction agent report builder)', () => {
  it('all probes null/empty → lastActiveAtMs null (server fail-opens to unknown-activity, never a stop)', () => {
    const r = buildIdleReport(sample());
    expect(r.lastActiveAtMs).toBeNull();
    expect(r.trafficPresent).toBe(false);
    expect(r.protectedJob).toBeNull();
    expect(r.health).toBe('unknown');
    expect(r.emittedAtMs).toBe(NOW);
  });

  it('a recent session input → lastActiveAtMs reflects it', () => {
    const r = buildIdleReport(sample({ lastSessionInputMs: NOW - 5_000 }));
    expect(r.lastActiveAtMs).toBe(NOW - 5_000);
  });

  it('live connections → trafficPresent true AND counts as active NOW (headless serving box never falsely idle)', () => {
    const r = buildIdleReport(sample({ liveConnections: 3 }));
    expect(r.trafficPresent).toBe(true);
    expect(r.lastActiveAtMs).toBe(NOW);
  });

  it('a serving request rate → trafficPresent true and active now', () => {
    const r = buildIdleReport(sample({ servingRequestRatePerMin: 12 }));
    expect(r.trafficPresent).toBe(true);
    expect(r.lastActiveAtMs).toBe(NOW);
  });

  it('CONSERVATIVE: a stale session input but live traffic → reports the NEWER (active now), never silence', () => {
    const r = buildIdleReport(sample({ lastSessionInputMs: NOW - 3_600_000, liveConnections: 1 }));
    expect(r.lastActiveAtMs).toBe(NOW); // max(stale session, now-from-connection) = now
  });

  it('a protected-job probe → a protectedJob lease with the jobId + allowlistVersion COPIED through (R2-2/R3)', () => {
    const r = buildIdleReport(
      sample({ protectedJobProbe: { active: true, remainingTtlSec: 600, jobId: 'job-7' }, allowlistVersion: 4 }),
    );
    expect(r.protectedJob).toEqual({ active: true, ttlSec: 600, jobId: 'job-7', allowlistVersion: 4 });
  });

  it('a protected-job probe with NO pushed allowlist (null) → allowlistVersion omitted (server treats not-protected)', () => {
    const r = buildIdleReport(
      sample({ protectedJobProbe: { active: true, remainingTtlSec: 60, jobId: 'j1' }, allowlistVersion: null }),
    );
    expect(r.protectedJob).toEqual({ active: true, ttlSec: 60, jobId: 'j1' });
    expect((r.protectedJob as { allowlistVersion?: number }).allowlistVersion).toBeUndefined();
  });

  it('an INACTIVE protected-job probe → no lease', () => {
    const r = buildIdleReport(
      sample({ protectedJobProbe: { active: false, remainingTtlSec: 600, jobId: 'j' }, allowlistVersion: 1 }),
    );
    expect(r.protectedJob).toBeNull();
  });

  it('clamps a huge agent ttlSec at the builder (belt-and-suspenders; the server clamp is authoritative)', () => {
    const r = buildIdleReport(
      sample({ protectedJobProbe: { active: true, remainingTtlSec: 999_999, jobId: 'j' }, allowlistVersion: 1 }),
    );
    expect(r.protectedJob?.ttlSec).toBe(PROTECTED_JOB_MAX_TTL_SEC);
  });

  it('health passes through; workloadObserved is advisory passthrough', () => {
    const r = buildIdleReport(sample({ healthProbe: 'up', workloadObserved: 'serving' }));
    expect(r.health).toBe('up');
    expect(r.workloadObserved).toBe('serving');
  });

  it('the agent NEVER concludes idle — there is no "idle" field; it only reports facts', () => {
    const r = buildIdleReport(sample());
    expect(r).not.toHaveProperty('idle');
  });
});

describe('clampTtlSec (§2.1.1 — ttl bound)', () => {
  it('clamps to the per-lease ceiling', () => {
    expect(clampTtlSec(PROTECTED_JOB_MAX_TTL_SEC + 1)).toBe(PROTECTED_JOB_MAX_TTL_SEC);
  });
  it('floors a fractional value', () => {
    expect(clampTtlSec(59.9)).toBe(59);
  });
  it('a negative / non-finite ttl → 0 (never a negative or unbounded lease; Infinity is non-finite → 0)', () => {
    expect(clampTtlSec(-5)).toBe(0);
    expect(clampTtlSec(NaN)).toBe(0);
    expect(clampTtlSec(Infinity)).toBe(0);
  });
});
