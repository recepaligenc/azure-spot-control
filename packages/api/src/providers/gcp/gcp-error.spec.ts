/**
 * `classifyGcpError` — the anti-collapse contract test (DOMAIN §4 / threat G6). Proves the 5 spot classes stay
 * DISTINCT, the GCP signal maps to the EXACT canonical class, quota-before-capacity precedence holds, and
 * `spot_price_too_low` is NEVER produced by GCP (documented N/A, not silently folded into `capacity`).
 */
import { WAKE_OPERATOR_ACTION } from '@idlezero/contracts';
import { classifyGcpError, type GcpErrorClass } from './gcp-error';
import {
  GCP_ERR_CAPACITY,
  GCP_ERR_QUOTA,
  GCP_ERR_QUOTA_AND_CAPACITY,
  GCP_ERR_SKU,
  GCP_ERR_AUTH,
  GCP_ERR_UNAUTHENTICATED,
  GCP_ERR_NETWORK,
  GCP_ERR_NOT_FOUND,
  GCP_ERR_UNKNOWN,
} from './__fixtures__/gcp-errors';

const SPOT_CLASSES = Object.keys(WAKE_OPERATOR_ACTION); // capacity · quota · spot_price_too_low · sku_region_unavailable

describe('classifyGcpError — spot taxonomy mapper (anti-collapse, G6)', () => {
  it('maps each GCP error fixture to the EXACT canonical class', () => {
    expect(classifyGcpError(GCP_ERR_CAPACITY)).toBe('capacity');
    expect(classifyGcpError(GCP_ERR_QUOTA)).toBe('quota');
    expect(classifyGcpError(GCP_ERR_SKU)).toBe('sku_region_unavailable');
    expect(classifyGcpError(GCP_ERR_AUTH)).toBe('auth');
    expect(classifyGcpError(GCP_ERR_UNAUTHENTICATED)).toBe('auth');
    expect(classifyGcpError(GCP_ERR_NETWORK)).toBe('network');
    expect(classifyGcpError(GCP_ERR_NOT_FOUND)).toBe('not_found');
    expect(classifyGcpError(GCP_ERR_UNKNOWN)).toBe('unknown');
  });

  it('applies QUOTA-BEFORE-CAPACITY precedence (both signals present → quota, the operator-action class)', () => {
    // A box that is BOTH out of quota AND in a capacity stockout must say "raise the quota", not "wait".
    expect(classifyGcpError(GCP_ERR_QUOTA_AND_CAPACITY)).toBe('quota');
  });

  it('NEVER produces spot_price_too_low for any GCP signal (GCP has no max-price bid — design §3.3)', () => {
    const fixtures = [
      GCP_ERR_CAPACITY, GCP_ERR_QUOTA, GCP_ERR_QUOTA_AND_CAPACITY, GCP_ERR_SKU,
      GCP_ERR_AUTH, GCP_ERR_UNAUTHENTICATED, GCP_ERR_NETWORK, GCP_ERR_NOT_FOUND, GCP_ERR_UNKNOWN,
    ];
    for (const f of fixtures) expect(classifyGcpError(f)).not.toBe('spot_price_too_low');
    // and a contrived "price"-looking GCP string is STILL not mapped (no GCP price signal exists).
    expect(classifyGcpError({ error: { errors: [{ code: 'SPOT_PRICE' }] } })).toBe('unknown');
  });

  it('a BARE RESOURCE_EXHAUSTED (gRPC 8 / generic, no pool-exhaustion signal) is NOT guessed as capacity', () => {
    // GCP/gRPC RESOURCE_EXHAUSTED (code 8) is OVERLOADED for BOTH quota AND stockout. With NO capacity-specific
    // signal it must NOT map to `capacity` (that would say "wait" forever when the real fix may be "raise quota") —
    // it falls through to `unknown` so the operator investigates rather than waiting on a mislabel.
    expect(classifyGcpError({ code: 8, message: 'RESOURCE_EXHAUSTED' })).toBe('unknown');
    expect(classifyGcpError({ error: { errors: [{ code: 'RESOURCE_EXHAUSTED' }] } })).toBe('unknown');
  });

  it('a stockout whose capacity evidence is ONLY in the NESTED errors[].message still classifies capacity (not unknown)', () => {
    // A real GCP Operation may carry the human stockout signal only in errors[].message with no capacity-specific code;
    // the mapper must read the nested message, not just the top-level/root one, or a genuine stockout becomes unknown.
    expect(classifyGcpError({ code: 8, error: { errors: [{ message: 'The zone does not have enough resources.' }] } })).toBe('capacity');
    expect(classifyGcpError({ error: { details: [{ message: 'Instances stockout in zone us-central1-a' }] } })).toBe('capacity');
  });

  it('a quota signal carried ONLY in the nested errors[].message still classifies quota (nested message is read)', () => {
    expect(classifyGcpError({ code: 8, error: { errors: [{ message: 'Quota CPUS exceeded.' }] } })).toBe('quota');
  });

  it('a RESOURCE_EXHAUSTED that ALSO carries a quota signal classifies quota (quota wins, never capacity)', () => {
    expect(classifyGcpError({ code: 8, message: 'RESOURCE_EXHAUSTED: Quota CPUS exceeded' })).toBe('quota');
    expect(
      classifyGcpError({ error: { errors: [{ code: 'RESOURCE_EXHAUSTED', reason: 'QUOTA_EXCEEDED' }] } }),
    ).toBe('quota');
  });

  it('keeps capacity ≠ quota ≠ sku_region_unavailable (no two distinct signals collapse to one class)', () => {
    const cls = new Set<GcpErrorClass>([
      classifyGcpError(GCP_ERR_CAPACITY),
      classifyGcpError(GCP_ERR_QUOTA),
      classifyGcpError(GCP_ERR_SKU),
    ]);
    expect(cls.size).toBe(3); // three distinct inputs → three distinct classes, never folded
  });

  it('every spot class it CAN produce is an EXACT string from the shared @idlezero/contracts enum (no drift)', () => {
    for (const f of [GCP_ERR_CAPACITY, GCP_ERR_QUOTA, GCP_ERR_SKU]) {
      const c = classifyGcpError(f);
      expect(SPOT_CLASSES).toContain(c); // identical to the canonical enum, never a generic `failed`
    }
  });

  it('is hostile-safe — a null/garbage/string error never throws, returns unknown', () => {
    expect(classifyGcpError(null)).toBe('unknown');
    expect(classifyGcpError(undefined)).toBe('unknown');
    expect(classifyGcpError('a plain string')).toBe('unknown');
    expect(classifyGcpError({ weird: { nested: 1 } })).toBe('unknown');
    expect(classifyGcpError([])).toBe('unknown');
  });
});
