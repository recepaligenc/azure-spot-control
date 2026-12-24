import { classifyDrift, type DriftInputs } from './classify-drift';
import type { DriftCloudV1, DriftProvenanceV1 } from '../../../../contracts/src/m11-observability';

// Behavior-named tests (§2 TDD) for the false-trust guard (O5). classifyDrift is a PURE 4-input diff
// (intent/model/cloud/provenance) that NEVER resolves a divergence by trusting one side. Exclude-vs-surface
// keys on MIRROR MEMBERSHIP (the row is in this org's mirror), NOT the live nonce value (codex BLOCKER #2/#4).

const prov = (over: Partial<DriftProvenanceV1> = {}): DriftProvenanceV1 => ({
  lastToolActionAt: null,
  lastToolAction: null,
  modelLastActionAt: null,
  withinLagWindow: false,
  ...over,
});

const base = (over: Partial<DriftInputs> = {}): DriftInputs => ({
  boxAzureId: '/sub/x/vm-a',
  inThisOrgMirror: true,
  intent: { manualOverride: null, manualOverrideUntil: null, scheduleEnabled: true, idlePolicyEnabled: false },
  model: { powerState: 'running', desiredState: 'running', quarantinedAt: null, externalResizeFact: false },
  cloud: 'not-read' as DriftCloudV1,
  provenance: prov(),
  ...over,
});

describe('classifyDrift — the false-trust guard (model-only default)', () => {
  it('a clean box with no recorded external-mutation fact is model-clean (NOT "cloud matches intent")', () => {
    const d = classifyDrift(base())!;
    expect(d.kind).toBe('model-clean');
    expect(d.trust).toBe('benign-lag');
    expect(d.cloud).toBe('not-read'); // we did NOT read the cloud — never claim agreement
  });

  it('a quarantined mirror row surfaces as left-managed / external-mutation even without a live read', () => {
    const d = classifyDrift(base({ model: { powerState: 'deallocated', desiredState: 'running', quarantinedAt: new Date('2026-06-29T00:00:00Z'), externalResizeFact: false } }))!;
    expect(d.kind).toBe('left-managed');
    expect(d.trust).toBe('external-mutation');
  });

  it('a recorded external-resize fact surfaces as external-resize drift (already audited, surfaced as drift)', () => {
    const d = classifyDrift(base({ model: { powerState: 'running', desiredState: 'running', quarantinedAt: null, externalResizeFact: true } }))!;
    expect(d.kind).toBe('external-resize');
    expect(d.trust).toBe('external-mutation');
  });

  it('an override tag that disagrees with the recorded desired state is tag-intent-drift', () => {
    const d = classifyDrift(base({
      intent: { manualOverride: 'stopped', manualOverrideUntil: null, scheduleEnabled: true, idlePolicyEnabled: false },
      model: { powerState: 'running', desiredState: 'running', quarantinedAt: null, externalResizeFact: false },
    }))!;
    expect(d.kind).toBe('tag-intent-drift');
    expect(d.trust).toBe('needs-review');
  });
});

// OVERRIDE=NONE (2026-10-27): a 'run' override carries a bounded `manualOverrideUntil`. Once it has passed the worker
// follows the schedule, so an expired 'run' must not be read as "this box is meant to be running".
describe('classifyDrift — an expired bounded override is not the intended power', () => {
  const NOW_MS = Date.parse('2026-06-29T20:00:00Z');
  const expiredRun = { manualOverride: 'run', manualOverrideUntil: '2026-06-29T18:00:00Z', scheduleEnabled: true, idlePolicyEnabled: false };
  const liveRead = (powerState: string): DriftCloudV1 => ({ powerState, priority: 'spot', managedByPresent: true, spotOrgMatches: true });

  it('model-only: an expired run vs a recorded desired of stopped is NOT tag-intent-drift', () => {
    const d = classifyDrift(base({
      nowMs: NOW_MS, intent: expiredRun,
      model: { powerState: 'deallocated', desiredState: 'stopped', quarantinedAt: null, externalResizeFact: false },
    }))!;
    expect(d.kind).toBe('model-clean');
  });

  it('model-only: the SAME run still inside its bound keeps winning, so it still disagrees with a stopped desired', () => {
    const d = classifyDrift(base({
      nowMs: NOW_MS, intent: { ...expiredRun, manualOverrideUntil: '2026-06-29T22:00:00Z' },
      model: { powerState: 'deallocated', desiredState: 'stopped', quarantinedAt: null, externalResizeFact: false },
    }))!;
    expect(d.kind).toBe('tag-intent-drift');
  });

  it('live: a deallocated box with an expired run is NOT power-drift (the schedule, not the stale run tag, is the intent)', () => {
    const d = classifyDrift(base({
      nowMs: NOW_MS, intent: expiredRun,
      model: { powerState: 'deallocated', desiredState: 'deallocated', quarantinedAt: null, externalResizeFact: false },
      cloud: liveRead('deallocated'),
    }))!;
    expect(d.kind).toBe('none');
  });
});

describe('classifyDrift — live read (?live=1)', () => {
  const liveCloud = (over: Partial<Extract<DriftCloudV1, object>> = {}): DriftCloudV1 => ({
    powerState: 'running', priority: 'spot', managedByPresent: true, spotOrgMatches: true, ...over,
  });

  it('live-confirmed intent==model==cloud is kind none', () => {
    const d = classifyDrift(base({ cloud: liveCloud() }))!;
    expect(d.kind).toBe('none');
  });

  it('model != cloud is NEVER none even when intent agrees with cloud (a true three-way diff, codex BLOCKER #3)', () => {
    // model says deallocated, cloud+intent say running → this is model-vs-cloud divergence, NOT agreement
    const d = classifyDrift(base({
      model: { powerState: 'deallocated', desiredState: 'running', quarantinedAt: null, externalResizeFact: false },
      cloud: liveCloud({ powerState: 'running' }),
      provenance: prov({ withinLagWindow: false }),
    }))!;
    expect(d.kind).not.toBe('none');
    expect(d.kind).toBe('power-drift');
  });

  it('a FAILED live read is never classified none — cloud:unread, surfaced (absent read != agreement, O5)', () => {
    const d = classifyDrift(base({ cloud: 'unread' }))!;
    expect(d.cloud).toBe('unread');
    expect(d.kind).not.toBe('none');
    expect(d.kind).toBe('unknown');
    expect(d.trust).toBe('needs-review');
  });

  it('cloud power != intent with NO explaining tool action is power-drift / external-mutation', () => {
    const d = classifyDrift(base({
      model: { powerState: 'running', desiredState: 'running', quarantinedAt: null, externalResizeFact: false },
      cloud: liveCloud({ powerState: 'deallocated' }),
      provenance: prov({ withinLagWindow: false }),
    }))!;
    expect(d.kind).toBe('power-drift');
    expect(d.trust).toBe('external-mutation');
  });

  it('model != cloud WITH a recent tool action inside the lag window is a BENIGN model-lag (not alarmed)', () => {
    const d = classifyDrift(base({
      model: { powerState: 'running', desiredState: 'running', quarantinedAt: null, externalResizeFact: false },
      cloud: liveCloud({ powerState: 'deallocated' }),
      provenance: prov({ withinLagWindow: true, lastToolAction: 'deallocate', lastToolActionAt: '2026-06-29T23:59:50Z' }),
    }))!;
    expect(d.kind).toBe('model-lag');
    expect(d.trust).toBe('benign-lag');
  });

  it('a mirrored box whose live managedBy is STRIPPED is left-managed / external-mutation (surfaced)', () => {
    const d = classifyDrift(base({ cloud: liveCloud({ managedByPresent: false }) }))!;
    expect(d.kind).toBe('left-managed');
    expect(d.trust).toBe('external-mutation');
  });

  it('a mirrored box whose live spotOrg now = a DIFFERENT org nonce (spotOrgMatches:false) is left-managed, surfaced, with NO foreign nonce echoed (O2)', () => {
    const d = classifyDrift(base({ cloud: liveCloud({ spotOrgMatches: false }) }))!;
    expect(d.kind).toBe('left-managed');
    expect(d.trust).toBe('external-mutation');
    expect(d.detail).toMatch(/left/i);
    expect(d.detail).not.toMatch(/n[0-9a-f]{24}/); // never echo the other org's nonce
  });
});

describe('classifyDrift — exclude-vs-surface keys on mirror membership, not the live nonce value', () => {
  it('a FOREIGN box NOT in this org mirror (stale id probe) is excluded entirely (null) — never reported as anyone drift', () => {
    const d = classifyDrift(base({ inThisOrgMirror: false, cloud: { powerState: 'running', priority: 'spot', managedByPresent: true, spotOrgMatches: false } }));
    expect(d).toBeNull();
  });

  it('an in-mirror box that diverges is ALWAYS surfaced (not excluded) — mirror membership is the key', () => {
    const d = classifyDrift(base({ inThisOrgMirror: true, cloud: { powerState: 'running', priority: 'spot', managedByPresent: false, spotOrgMatches: false } }));
    expect(d).not.toBeNull();
    expect(d!.kind).toBe('left-managed');
  });

  it('never emits a raw cross-org identifier in any detail string', () => {
    const cases: DriftInputs[] = [
      base({ cloud: 'unread' }),
      base({ cloud: { powerState: 'deallocated', priority: 'spot', managedByPresent: false, spotOrgMatches: false } }),
      base({ model: { powerState: 'deallocated', desiredState: 'running', quarantinedAt: new Date(), externalResizeFact: false } }),
    ];
    for (const c of cases) {
      const d = classifyDrift(c);
      if (d) expect(d.detail).not.toMatch(/n[0-9a-f]{24}/);
    }
  });
});


describe('classifyDrift — canonical override intent and real power convergence', () => {
  const nowMs = Date.parse('2026-11-02T12:00:00Z');
  const intent = (manualOverride: string, manualOverrideUntil: string | null = '2026-11-02T13:00:00Z') => ({ manualOverride, manualOverrideUntil, scheduleEnabled: true, idlePolicyEnabled: false });
  const model = (powerState: string, desiredState: string) => ({ powerState, desiredState, quarantinedAt: null, externalResizeFact: false });
  const cloud = (powerState: string): DriftCloudV1 => ({ powerState, priority: 'spot', managedByPresent: true, spotOrgMatches: true });

  it.each(['2026-11-02T13:00:00Z', null, ''])('active or sticky run agrees with running intent/model/cloud (until %s)', (until) => {
    const input = base({ nowMs, intent: intent('run', until), model: model('running', 'running') });
    expect(classifyDrift(input)?.kind).toBe('model-clean');
    expect(classifyDrift({ ...input, cloud: cloud('running') })?.kind).toBe('none');
  });

  it('active stop agrees with stopped desired and deallocated model/cloud', () => {
    const input = base({ nowMs, intent: intent('stop'), model: model('deallocated', 'stopped') });
    expect(classifyDrift(input)?.kind).toBe('model-clean');
    expect(classifyDrift({ ...input, cloud: cloud('deallocated') })?.kind).toBe('none');
  });

  it('an allocated stopped VM has not converged to scale-to-zero intent', () => {
    expect(classifyDrift(base({ nowMs, intent: intent('stop'), model: model('stopped', 'stopped'), cloud: cloud('stopped') }))?.kind).toBe('power-drift');
  });

  it.each(['2026-11-02T11:00:00Z', '2026-11-02T12:00:00Z', 'invalid'])('expired or invalid run falls back to stopped desired (until %s)', (until) => {
    const input = base({ nowMs, intent: intent('run', until), model: model('deallocated', 'stopped') });
    expect(classifyDrift(input)?.kind).toBe('model-clean');
    expect(classifyDrift({ ...input, cloud: cloud('deallocated') })?.kind).toBe('none');
  });

  it('explicit none falls back to desired instead of becoming a power state', () => {
    const input = base({ nowMs, intent: intent('none'), model: model('running', 'running') });
    expect(classifyDrift(input)?.kind).toBe('model-clean');
    expect(classifyDrift({ ...input, cloud: cloud('running') })?.kind).toBe('none');
  });

  it('normalization preserves a real model/cloud disagreement and recent-action lag', () => {
    const input = base({ nowMs, intent: intent('run'), model: model('deallocated', 'running'), cloud: cloud('running') });
    expect(classifyDrift(input)?.kind).toBe('power-drift');
    expect(classifyDrift({ ...input, provenance: prov({ withinLagWindow: true }) })?.kind).toBe('model-lag');
    expect(classifyDrift({ ...input, cloud: 'unread' })?.kind).toBe('unknown');
  });
  it.each(['2026-11-02T11:00:00Z', '2026-11-02T12:00:00Z', 'invalid'])('expired or invalid stop falls back to running desired (until %s)', (until) => {
    const input = base({ nowMs, intent: intent('stop', until), model: model('running', 'running') });
    expect(classifyDrift(input)?.kind).toBe('model-clean');
    expect(classifyDrift({ ...input, cloud: cloud('running') })?.kind).toBe('none');
  });

  it('an unrecognized intent stays surfaced instead of being guessed to mean no override', () => {
    const input = base({ nowMs, intent: intent('unexpected'), model: model('running', 'running') });
    expect(classifyDrift(input)?.kind).toBe('tag-intent-drift');
    expect(classifyDrift({ ...input, cloud: cloud('running') })?.kind).toBe('power-drift');
  });

  it('preserves a legacy stopped literal without reinterpreting it as canonical desired stopped', () => {
    const input = base({ nowMs, intent: intent('stopped'), model: model('stopped', 'running'), cloud: cloud('stopped') });
    expect(classifyDrift(input)?.kind).toBe('none');
    expect(classifyDrift({ ...input, cloud: 'not-read' })?.kind).toBe('tag-intent-drift');
  });

});
