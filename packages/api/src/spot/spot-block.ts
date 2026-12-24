import { envNumber } from '../common/env-number';
// ONE source of truth for the spot "blocked" verdicts (§3.6). Previously these booleans were duplicated
// inline in vms.service (×2), system-health, and (divergently) the alerts layer — which let the alert banner
// disagree with the VM cards. They are DISTINCT concepts (spot gate): quota ≠ capacity ≠ eviction.
//   - quota: the start hit a subscription vCPU QUOTA cap — actionable (raise the limit), not a retry-will-fix.
//   - capacity: repeated spot-start failures at/over the threshold with no quota cause — no capacity right now.
//   - evicted: Azure preempted a running VM (evictedAt open) and it has not been seen running since.
export const SPOT_THRESHOLD = envNumber('SPOT_FALLBACK_THRESHOLD', 5, { integer: true });

export interface SpotBlockState {
  priority: string;
  spotStartFailures: number;
  lastStartError: string | null;
}

export function isQuotaBlocked(v: SpotBlockState): boolean {
  return v.priority === 'spot' && v.lastStartError === 'quota';
}

export function isCapacityBlocked(v: SpotBlockState): boolean {
  // Key on the ACTUAL class, not "not quota" (codex): with the richer taxonomy (spot_price_too_low /
  // sku_region_unavailable), a price/SKU-blocked VM carrying a stale capacity streak must NOT read as capacity —
  // it needs a different action (raise max-price / change SKU), not "wait for capacity".
  return v.priority === 'spot' && v.lastStartError === 'capacity' && v.spotStartFailures >= SPOT_THRESHOLD;
}
