/**
 * Spot max-price (bid ceiling) domain rule — ONE source of truth, shared by the single-tenant create/update path
 * AND the multi-tenant VM ops (no duplication, §3.6). Pure: no I/O, trivially testable.
 *
 * -1 = bid up to the on-demand price (never evicted for price). A positive value is a $/hour ceiling; 0 or a
 * sub-$0.001 cap guarantees immediate eviction (un-runnable), so it is rejected as a footgun.
 */
export function maxPriceError(maxPrice: number): string | null {
  if (!Number.isFinite(maxPrice)) return 'maxPrice is required (-1 = up to the on-demand price)';
  if (maxPrice < -1 || maxPrice > 1000) return 'maxPrice must be -1 (up to on-demand) or a positive cap up to 1000';
  if (maxPrice === 0 || (maxPrice > 0 && maxPrice < 0.001)) {
    return 'maxPrice of 0 (or a sub-$0.001 cap) guarantees immediate eviction — use -1 (up to on-demand) or a realistic cap';
  }
  return null;
}
