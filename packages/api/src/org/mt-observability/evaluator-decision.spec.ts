import { decideSloTransition, decideDriftTransition, HYSTERESIS_N, type SubjectState } from './evaluator-decision';
import type { SloVerdict, DriftKind } from '../../../../contracts/src/m11-observability';

// Behavior-named tests (§2 TDD) for the PURE evaluator transition decision (O12). Emit on a TRANSITION only, with
// per-subject hysteresis (N consecutive evals) + dedupe — a re-eval of the same verdict/box-kind is a no-op. Per
// subject, NOT a fleet fingerprint (codex MAJOR #5) — so an A→A+B→B churn never re-alarms the unchanged box.

const state = (over: Partial<SubjectState> = {}): SubjectState => ({ last: null, consecutive: 0, ...over });

describe('decideSloTransition — SLO verdict crossings with hysteresis', () => {
  it('does NOT emit on the first observation below hysteresis (a one-tick blip never pages)', () => {
    const r = decideSloTransition('breaching' as SloVerdict, state({ last: 'healthy' }));
    expect(r.emit).toBeNull();
    expect(r.nextState.consecutive).toBe(1);
  });

  it('emits the breaching transition once it holds for N consecutive evals', () => {
    let s = state({ last: 'healthy' });
    let emitted = null as string | null;
    for (let i = 0; i < HYSTERESIS_N; i++) {
      const r = decideSloTransition('breaching' as SloVerdict, s);
      s = r.nextState;
      if (r.emit) emitted = r.emit;
    }
    expect(emitted).toBe('breaching');
    expect(s.last).toBe('breaching');
  });

  it('a re-eval of the SAME settled verdict is a no-op (dedupe — no second notification)', () => {
    const r = decideSloTransition('breaching' as SloVerdict, state({ last: 'breaching', consecutive: HYSTERESIS_N }));
    expect(r.emit).toBeNull();
  });

  it('emits a recovery when a breaching SLO returns to healthy (held N evals)', () => {
    let s = state({ last: 'breaching', consecutive: HYSTERESIS_N });
    let emitted = null as string | null;
    for (let i = 0; i < HYSTERESIS_N; i++) {
      const r = decideSloTransition('healthy' as SloVerdict, s);
      s = r.nextState;
      if (r.emit) emitted = r.emit;
    }
    expect(emitted).toBe('recovered');
  });

  it('an unknown verdict never emits (a thin basis is not a breach)', () => {
    const r = decideSloTransition('unknown' as SloVerdict, state({ last: 'healthy' }));
    expect(r.emit).toBeNull();
  });

  it('a FLAPPING healthy→breaching→degraded never settles degraded on tick 2 (hysteresis is per-candidate, codex MAJOR #6)', () => {
    // tick 1: breaching (candidate=breaching, consecutive=1) — no emit
    let s = state({ last: 'healthy' });
    let r = decideSloTransition('breaching' as SloVerdict, s);
    expect(r.emit).toBeNull();
    s = r.nextState;
    expect(s.pending).toBe('breaching');
    // tick 2: a DIFFERENT candidate (degraded) — must RESTART the count, NOT settle degraded
    r = decideSloTransition('degraded' as SloVerdict, s);
    expect(r.emit).toBeNull();
    s = r.nextState;
    expect(s.last).toBe('healthy'); // still not settled
    expect(s.pending).toBe('degraded');
    // tick 3: degraded again → NOW it has held N=2 consecutive → settle + emit degraded
    r = decideSloTransition('degraded' as SloVerdict, s);
    expect(r.emit).toBe('degraded');
  });
});

describe('decideDriftTransition — per-box drift crossings (per subject, not a fleet hash)', () => {
  it('emits external-mutation once a box first drifts to left-managed (held N evals)', () => {
    let s = state({ last: 'model-clean' });
    let emitted = null as string | null;
    for (let i = 0; i < HYSTERESIS_N; i++) {
      const r = decideDriftTransition('left-managed' as DriftKind, s);
      s = r.nextState;
      if (r.emit) emitted = r.emit;
    }
    expect(emitted).toBe('external-mutation');
  });

  it('a re-eval of the same drifted box is a no-op (a left-managed→left-managed re-eval does not re-alarm)', () => {
    const r = decideDriftTransition('left-managed' as DriftKind, state({ last: 'left-managed', consecutive: HYSTERESIS_N }));
    expect(r.emit).toBeNull();
  });

  it('emits recovered when a drifted box clears back to model-clean', () => {
    let s = state({ last: 'left-managed', consecutive: HYSTERESIS_N });
    let emitted = null as string | null;
    for (let i = 0; i < HYSTERESIS_N; i++) {
      const r = decideDriftTransition('model-clean' as DriftKind, s);
      s = r.nextState;
      if (r.emit) emitted = r.emit;
    }
    expect(emitted).toBe('recovered');
  });

  it('a benign model-clean/model-lag/none box never emits a drift notification', () => {
    for (const k of ['model-clean', 'model-lag', 'none'] as DriftKind[]) {
      expect(decideDriftTransition(k, state({ last: null })).emit).toBeNull();
    }
  });
});
