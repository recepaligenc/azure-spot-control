import type { RegionV1, SelectedSizePriceV1 } from '@idlezero/contracts';
import type { MtEviction } from '../api';

/** These rates are Azure major currency units, not Stripe minor units. Keep tiny nonzero prices visible. */
export function placementSpotPrice(price: SelectedSizePriceV1 | null, size: string, region: string): string | null {
  if (!price || price.size !== size || price.region !== region || price.basis !== 'payg-list-compute-only'
    || price.spotCapable !== true || typeof price.spotHourly !== 'number' || !Number.isFinite(price.spotHourly)
    || price.spotHourly < 0 || typeof price.currency !== 'string' || !/^[A-Z]{3}$/.test(price.currency)) return null;
  try {
    // Only recognition comes from Intl, never the number of fraction digits (the API already uses major units).
    if (!Intl.supportedValuesOf('currency').includes(price.currency)) return null;
    const amount = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 6, useGrouping: false }).format(price.spotHourly);
    return `${price.currency} ${amount}/hour`;
  } catch { return null; }
}

/** Counts are org records from the last 30 recording days, attributed using the CURRENT VM mirror. No matching
 * bucket means unknown history, not zero observed evictions or a measured Azure eviction probability. */
export function placementEvictions(data: MtEviction | null, size: string, region: string): number | null {
  if (!data || !Array.isArray(data.perSku)) return null;
  const matches = data.perSku.filter((r) => r && r.sku === size && r.region === region);
  if (matches.length !== 1) return null;
  const count = matches[0].evictions;
  return Number.isSafeInteger(count) && count >= 0 ? count : null;
}

export type PlacementGeography = { kind: 'unknown' } | { kind: 'same' | 'different'; from: string; to: string };
export function placementGeography(regions: RegionV1[], from: string, to: string): PlacementGeography {
  const read = (name: string) => {
    const rows = regions.filter((r) => r.name === name);
    const value = rows.length === 1 ? rows[0].geographyGroup : null;
    if (typeof value !== 'string') return null;
    const text = value.trim();
    return text.length > 0 && text.length <= 80 && ![...text].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127) ? text : null;
  };
  const a = read(from), b = read(to);
  return a && b ? { kind: a === b ? 'same' : 'different', from: a, to: b } : { kind: 'unknown' };
}
