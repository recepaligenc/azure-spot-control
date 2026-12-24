import { ObservabilityEvaluator, type EvaluatorDeps } from './observability-evaluator';
import { HYSTERESIS_N } from './evaluator-decision';
import type { ObservabilityNotificationV1 } from '../../../../contracts/src/m11-observability';

// Behavior-named tests (§2 TDD) for the evaluator job (§3.1). It emits on a TRANSITION only with per-subject
// hysteresis (O12), is read-only on every cloud/fact (model-only — no per-tick live read), PRUNES per-box drift
// state for boxes gone from the mirror (bounded growth, O7), and caps drift transitions per eval (mass event →
// one rollup). The decision logic itself is covered in evaluator-decision.spec; here we test the JOB wiring. The
// evaluator builds its own per-org system ctx internally (we assert orgId on the emitted notifications).

type StateRow = { last: string; consecutive: number; pending?: string };
function makeDeps(over: Partial<{ slo: unknown; drift: unknown; stateRows: Map<string, StateRow>; driftRows: string[] }> = {}) {
  const emitted: ObservabilityNotificationV1[] = [];
  const stateRows = over.stateRows ?? new Map<string, StateRow>();
  const deleted: string[] = [];
  const deps: EvaluatorDeps = {
    listActiveOrgIds: async () => ['oeng'],
    sloVerdicts: async () => (over.slo as never) ?? [],
    driftKindsByBox: async () => (over.drift as never) ?? [],
    getState: async (_ctx, id) => {
      const r = stateRows.get(id);
      return r ? { last: r.last, consecutive: r.consecutive, pending: r.pending ?? null } : null;
    },
    putState: async (_ctx, id, st) => { stateRows.set(id, { last: st.last ?? stateRows.get(id)?.last ?? '', consecutive: st.consecutive, pending: st.pending ?? undefined }); },
    listDriftStateIds: async () => over.driftRows ?? [...stateRows.keys()].filter((k) => k.startsWith('drift:')),
    deleteState: async (_ctx, id) => { deleted.push(id); stateRows.delete(id); },
    emit: (n) => { emitted.push(n); },
  };
  return { deps, emitted, stateRows, deleted };
}

describe('ObservabilityEvaluator — transition-only, per-subject, pruning job', () => {
  it('emits an SLO breaching notification once a verdict holds for N evals (transition only)', async () => {
    const slo = [{ kind: 'wake-success', verdict: 'breaching' }];
    const { deps, emitted, stateRows } = makeDeps({ slo, stateRows: new Map([['slo:wake-success', { last: 'healthy', consecutive: HYSTERESIS_N - 1, pending: 'breaching' }]]) });
    const ev = new ObservabilityEvaluator(deps);
    await ev.runOnce();
    expect(emitted).toHaveLength(1);
    expect(emitted[0].kind).toBe('slo');
    expect(emitted[0].transition).toBe('breaching');
    expect(emitted[0].orgId).toBe('oeng');
    expect(stateRows.get('slo:wake-success')!.last).toBe('breaching');
  });

  it('a re-eval of an already-settled breach is a NO-OP (dedupe — no second notification)', async () => {
    const slo = [{ kind: 'wake-success', verdict: 'breaching' }];
    const { deps, emitted } = makeDeps({ slo, stateRows: new Map([['slo:wake-success', { last: 'breaching', consecutive: 0 }]]) });
    await new ObservabilityEvaluator(deps).runOnce();
    expect(emitted).toHaveLength(0);
  });

  it('emits a per-box drift external-mutation notification (per subject, never a fleet hash)', async () => {
    const drift = [{ accountId: 'a1', boxAzureId: '/sub/x/vm-a', kind: 'left-managed' }];
    const { deps, emitted } = makeDeps({ drift, stateRows: new Map([['drift:a1:/sub/x/vm-a', { last: 'model-clean', consecutive: HYSTERESIS_N - 1, pending: 'left-managed' }]]) });
    await new ObservabilityEvaluator(deps).runOnce();
    expect(emitted).toHaveLength(1);
    expect(emitted[0].kind).toBe('drift');
    expect(emitted[0].transition).toBe('external-mutation');
    expect(emitted[0].subject).toEqual({ accountId: 'a1', boxAzureId: '/sub/x/vm-a' });
  });

  it('an A→A+B→B churn never re-alarms the unchanged box (per-subject state)', async () => {
    // A is already settled-drifted; B newly appears drifting. Only B should (after hysteresis) be a candidate.
    const drift = [
      { accountId: 'a1', boxAzureId: '/sub/x/vm-A', kind: 'left-managed' }, // already settled
      { accountId: 'a1', boxAzureId: '/sub/x/vm-B', kind: 'left-managed' }, // new, at hysteresis edge
    ];
    const { deps, emitted } = makeDeps({
      drift,
      stateRows: new Map([
        ['drift:a1:/sub/x/vm-A', { last: 'left-managed', consecutive: 0 }],
        ['drift:a1:/sub/x/vm-B', { last: 'model-clean', consecutive: HYSTERESIS_N - 1, pending: 'left-managed' }],
      ]),
    });
    await new ObservabilityEvaluator(deps).runOnce();
    expect(emitted).toHaveLength(1);
    expect(emitted[0].subject).toEqual({ accountId: 'a1', boxAzureId: '/sub/x/vm-B' });
  });

  it('PRUNES a per-box drift state row for a box no longer in the mirror (bounded growth, O7) AND emits a final recovery', async () => {
    // the box is gone from drift output (mirror) but a stale ALARMING state row exists → tombstone-then-prune:
    // emit ONE final recovered, then delete (the design §3.1) — a drifted box that leaves isn't silently dropped
    const { deps, deleted, emitted } = makeDeps({
      drift: [],
      driftRows: ['drift:a1:/sub/x/vm-gone'],
      stateRows: new Map([['drift:a1:/sub/x/vm-gone', { last: 'left-managed', consecutive: 0 }]]),
    });
    await new ObservabilityEvaluator(deps).runOnce();
    expect(deleted).toContain('drift:a1:/sub/x/vm-gone');
    expect(emitted).toHaveLength(1);
    expect(emitted[0].transition).toBe('recovered');
    expect(emitted[0].subject).toEqual({ accountId: 'a1', boxAzureId: '/sub/x/vm-gone' });
  });

  it('prunes a NON-alarming stale row WITHOUT emitting a recovery (only a previously-drifted box recovers)', async () => {
    const { deps, deleted, emitted } = makeDeps({
      drift: [],
      driftRows: ['drift:a1:/sub/x/vm-clean'],
      stateRows: new Map([['drift:a1:/sub/x/vm-clean', { last: 'model-clean', consecutive: 0 }]]),
    });
    await new ObservabilityEvaluator(deps).runOnce();
    expect(deleted).toContain('drift:a1:/sub/x/vm-clean');
    expect(emitted).toHaveLength(0);
  });

  it('caps drift transitions per eval (a mass external event yields a bounded number of pages, not N)', async () => {
    // 100 boxes all transition to left-managed at the hysteresis edge → capped emissions
    const drift = Array.from({ length: 100 }, (_, i) => ({ accountId: 'a1', boxAzureId: `/sub/x/vm-${i}`, kind: 'left-managed' }));
    const stateRows = new Map(drift.map((d) => [`drift:a1:${d.boxAzureId}`, { last: 'model-clean', consecutive: HYSTERESIS_N - 1, pending: 'left-managed' }] as const));
    const { deps, emitted } = makeDeps({ drift, stateRows });
    await new ObservabilityEvaluator(deps).runOnce();
    expect(emitted.length).toBeLessThanOrEqual(ObservabilityEvaluator.DRIFT_TRANSITION_CAP_PER_EVAL);
  });

  it('does NOT delete a stale ALARMING drift row whose recovery is cap-suppressed (deferred to a later pass, codex r3)', async () => {
    // CAP active-transition emits exhaust the cap; a stale alarming row to be pruned can't emit its recovery → keep it
    const CAP = ObservabilityEvaluator.DRIFT_TRANSITION_CAP_PER_EVAL;
    const drift = Array.from({ length: CAP }, (_, i) => ({ accountId: 'a1', boxAzureId: `/sub/x/vm-active-${i}`, kind: 'left-managed' }));
    const stateRows = new Map<string, StateRow>(drift.map((d) => [`drift:a1:${d.boxAzureId}`, { last: 'model-clean', consecutive: HYSTERESIS_N - 1, pending: 'left-managed' }] as const));
    // a stale alarming row for a box NOT in the current drift facts (gone from mirror) — its recovery should be deferred
    stateRows.set('drift:a1:/sub/x/vm-stale', { last: 'left-managed', consecutive: 0 });
    const { deps, deleted, emitted } = makeDeps({ drift, driftRows: [...stateRows.keys()], stateRows });
    await new ObservabilityEvaluator(deps).runOnce();
    expect(emitted.length).toBe(CAP); // the cap was spent on the active transitions
    expect(deleted).not.toContain('drift:a1:/sub/x/vm-stale'); // the stale alarming row is KEPT (recovery not yet emitted)
  });

  it('a detail string never echoes a cross-org nonce (O2)', async () => {
    const drift = [{ accountId: 'a1', boxAzureId: '/sub/x/vm-a', kind: 'left-managed' }];
    const { deps, emitted } = makeDeps({ drift, stateRows: new Map([['drift:a1:/sub/x/vm-a', { last: 'model-clean', consecutive: HYSTERESIS_N - 1, pending: 'left-managed' }]]) });
    await new ObservabilityEvaluator(deps).runOnce();
    for (const n of emitted) expect(n.detail).not.toMatch(/n[0-9a-f]{24}/);
  });
});
