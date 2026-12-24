/**
 * PURE SLO-target validator (§3.6, O11). A target is validated per-kind (type + range) BEFORE any write — a
 * NaN/negative/out-of-range value, or an unknown kind, is REJECTED (the controller maps it to a 400, no write).
 * Whitelist (the four canonical kinds), not blacklist — a `__proto__`/`$where` kind is rejected, never used to
 * build a collection name or pollute a prototype.
 */
import type { SloKind, SloUnit } from '../../../../contracts/src/m11-observability';

const KIND_SPEC: Record<SloKind, { unit: SloUnit; min: number; max: number; integerOnly?: boolean }> = {
  'reconcile-liveness': { unit: 'bool', min: 0, max: 1, integerOnly: true },
  'wake-success': { unit: 'pct', min: 0, max: 100 },
  'wake-latency': { unit: 'seconds', min: 0, max: 3600 },
  'eviction-rate': { unit: 'per-running-vm-day', min: 0, max: 1000 },
};

export type SloTargetValidation = { ok: true; unit: SloUnit } | { ok: false; reason: string };

/** Validate `(kind, target)`. Returns `{ ok, unit }` or `{ ok:false, reason }` — never throws. */
export function validateSloTarget(kind: SloKind, target: number): SloTargetValidation {
  if (!Object.prototype.hasOwnProperty.call(KIND_SPEC, kind)) {
    return { ok: false, reason: 'unknown slo kind' };
  }
  const spec = KIND_SPEC[kind];
  if (typeof target !== 'number' || !Number.isFinite(target)) {
    return { ok: false, reason: 'target must be a finite number' };
  }
  if (spec.integerOnly && !Number.isInteger(target)) {
    return { ok: false, reason: 'target must be an integer' };
  }
  if (target < spec.min || target > spec.max) {
    return { ok: false, reason: `target out of range [${spec.min}..${spec.max}]` };
  }
  return { ok: true, unit: spec.unit };
}
