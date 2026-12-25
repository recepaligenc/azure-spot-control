import { boxPriorityError, onDemandGuardrailDecision, SIZE_CATALOG } from '@idlezero/contracts';

// BEYOND-SPOT wave C1 — the priority/size/maxPrice combination validator (pure).
const known = (s: string) => SIZE_CATALOG.some((e) => e.size === s);
const spotCapable = (s: string) => SIZE_CATALOG.find((e) => e.size === s)?.spotCapable === true;

describe('boxPriorityError (C1 priority/size/maxPrice)', () => {
  it('spot (default) with a spot-capable size + a maxPrice is valid', () => {
    expect(boxPriorityError('spot', 'Standard_D2as_v5', -1, known, spotCapable)).toBeNull();
    expect(boxPriorityError(undefined, 'Standard_D2as_v5', 0.5, known, spotCapable)).toBeNull();
  });

  it('spot with a NON-spot-capable size (B-series) is refused with a named reason', () => {
    const e = boxPriorityError('spot', 'Standard_B2s', undefined, known, spotCapable);
    expect(e).toMatch(/cannot be a spot VM/i);
  });

  it('on-demand allows a B-series size', () => {
    expect(boxPriorityError('on-demand', 'Standard_B2s', undefined, known, spotCapable)).toBeNull();
    expect(boxPriorityError('on-demand', 'Standard_D2as_v5', undefined, known, spotCapable)).toBeNull();
  });

  it('on-demand REJECTS maxPrice (spot-only bid ceiling)', () => {
    const e = boxPriorityError('on-demand', 'Standard_B2s', 0.5, known, spotCapable);
    expect(e).toMatch(/maxPrice.*spot-only/i);
  });

  it('an unknown size is refused', () => {
    expect(boxPriorityError('spot', 'Standard_ZZZ', undefined, known, spotCapable)).toMatch(/unknown size/i);
  });

  it('an invalid priority string is refused', () => {
    expect(boxPriorityError('regular' as never, 'Standard_D2as_v5', undefined, known, spotCapable)).toMatch(/priority must be/i);
  });
});

describe('onDemandGuardrailDecision (C1 §5.5)', () => {
  const base = { thisMonthlyUsd: 200, existingOnDemandMonthlyUsd: 0, confirmThresholdUsd: 150, monthlyCapUsd: null, confirmed: false };
  it('over the confirm threshold + not confirmed → confirm-required (with the amount)', () => {
    expect(onDemandGuardrailDecision(base)).toEqual({ kind: 'confirm-required', thisMonthlyUsd: 200, thresholdUsd: 150 });
  });
  it('confirmed → ok', () => {
    expect(onDemandGuardrailDecision({ ...base, confirmed: true })).toEqual({ kind: 'ok' });
  });
  it('under the threshold → ok', () => {
    expect(onDemandGuardrailDecision({ ...base, thisMonthlyUsd: 100 })).toEqual({ kind: 'ok' });
  });
  it('a hard cap breach BLOCKS even when confirmed', () => {
    const d = onDemandGuardrailDecision({ thisMonthlyUsd: 60, existingOnDemandMonthlyUsd: 500, confirmThresholdUsd: 150, monthlyCapUsd: 500, confirmed: true });
    expect(d).toEqual({ kind: 'over-cap', totalMonthlyUsd: 560, capUsd: 500 });
  });
  it('UNKNOWN cost never blocks (null-not-$0): confirm-threshold skipped on null estimate', () => {
    expect(onDemandGuardrailDecision({ ...base, thisMonthlyUsd: null })).toEqual({ kind: 'ok' });
  });
  it('cap not enforced when the existing sum is unknown (can never PROVE a breach)', () => {
    expect(onDemandGuardrailDecision({ thisMonthlyUsd: 600, existingOnDemandMonthlyUsd: null, confirmThresholdUsd: null, monthlyCapUsd: 500, confirmed: true })).toEqual({ kind: 'ok' });
  });
  it('thresholds of null = that guard is off', () => {
    expect(onDemandGuardrailDecision({ thisMonthlyUsd: 9999, existingOnDemandMonthlyUsd: 0, confirmThresholdUsd: null, monthlyCapUsd: null, confirmed: false })).toEqual({ kind: 'ok' });
  });
});
