import { validateSloTarget } from './validate-slo-target';

// Behavior-named tests (§2 TDD) for the pure SLO-target validator (O11). A bad target value must be REJECTED
// before any write — NaN/negative/out-of-range → invalid, no crash, no write (the controller maps to a 400).

describe('validateSloTarget — per-kind type/range validation (O11)', () => {
  it('accepts a valid wake-success percentage (0..100)', () => {
    expect(validateSloTarget('wake-success', 95).ok).toBe(true);
  });
  it('rejects a wake-success percentage above 100', () => {
    const r = validateSloTarget('wake-success', 150);
    expect(r.ok).toBe(false);
  });
  it('rejects a negative wake-latency seconds', () => {
    expect(validateSloTarget('wake-latency', -5).ok).toBe(false);
  });
  it('accepts a positive wake-latency seconds', () => {
    expect(validateSloTarget('wake-latency', 60).ok).toBe(true);
  });
  it('rejects NaN for any kind (no crash, no write)', () => {
    expect(validateSloTarget('eviction-rate', NaN).ok).toBe(false);
  });
  it('rejects an unknown slo kind (enum allowlist, not blacklist)', () => {
    expect(validateSloTarget('__proto__' as never, 1).ok).toBe(false);
    expect(validateSloTarget('not-a-kind' as never, 1).ok).toBe(false);
  });
  it('accepts a non-negative eviction-rate', () => {
    expect(validateSloTarget('eviction-rate', 0.5).ok).toBe(true);
  });
  it('reconcile-liveness target must be a boolean-ish 0 or 1', () => {
    expect(validateSloTarget('reconcile-liveness', 1).ok).toBe(true);
    expect(validateSloTarget('reconcile-liveness', 5).ok).toBe(false);
  });
  it('returns the validated unit for a valid kind', () => {
    expect(validateSloTarget('wake-latency', 60)).toMatchObject({ ok: true, unit: 'seconds' });
  });
});
