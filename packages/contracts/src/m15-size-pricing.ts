// M15 — Size price transparency (BEYOND-SPOT-DESIGN.md wave C3, owner GATE-A 2026-07-10). Show each VM size's
// SPOT and ON-DEMAND hourly price + the 24/7 monthly reference, so the user sees what a size costs before picking.
// The rates come from the PUBLIC Azure Retail Prices API — **PAYG list, COMPUTE-ONLY** (excludes OS/data disk,
// public IP, egress, and any reservation/savings/AHB/EA-MCA discount, credits, tax, FX). `null` — never 0 — when a
// rate is unknown (the existing "— not $0" honesty rule). Type-only + the size catalog + a pure monthly helper.

/** Average hours per month for the 24/7 reference (30.42 days × 24). */
export const HOURS_PER_MONTH = 730;

/**
 * The VM size catalog the picker offers. `spotCapable` gates spot creation (B-series burstable can NEVER be spot).
 * This is the SINGLE source of truth for "which sizes exist + their shape + can they be spot"; the create-box
 * spot whitelist is the `spotCapable` subset. On-demand creation (wave C1) uses the whole catalog.
 */
export interface SizeCatalogEntryV1 {
  size: string;
  vCpus: number;
  ramGiB: number;
  spotCapable: boolean;
}

export const SIZE_CATALOG: readonly SizeCatalogEntryV1[] = [
  // spot-capable (today's CREATE_BOX_SIZES) — the recommended scale-to-zero dev boxes
  { size: 'Standard_D2as_v5', vCpus: 2, ramGiB: 8, spotCapable: true },
  { size: 'Standard_D4as_v5', vCpus: 4, ramGiB: 16, spotCapable: true },
  { size: 'Standard_F2s_v2', vCpus: 2, ramGiB: 4, spotCapable: true },
  { size: 'Standard_F4s_v2', vCpus: 4, ramGiB: 8, spotCapable: true },
  { size: 'Standard_F8s_v2', vCpus: 8, ramGiB: 16, spotCapable: true },
  { size: 'Standard_F8as_v7', vCpus: 8, ramGiB: 32, spotCapable: true },
  { size: 'Standard_D8as_v5', vCpus: 8, ramGiB: 32, spotCapable: true },
  // NORMAL (on-demand-only) sizes — B-series burstable, CANNOT be spot. Shown for cost visibility; creatable only
  // once on-demand create (wave C1) lands. Common dev sizes.
  { size: 'Standard_B2s', vCpus: 2, ramGiB: 4, spotCapable: false },
  { size: 'Standard_B2ms', vCpus: 2, ramGiB: 8, spotCapable: false },
  { size: 'Standard_B4ms', vCpus: 4, ramGiB: 16, spotCapable: false },
] as const;

/** A size's price snapshot for a region. COMPUTE-ONLY, PAYG list. `null` (never 0) when unknown. */
export interface SizePriceV1 {
  size: string;
  region: string;
  currency: string | null;
  spotHourly: number | null; // null for a non-spot-capable size OR when the spot rate is unknown
  onDemandHourly: number | null;
  onDemandMonthly247: number | null; // onDemandHourly × HOURS_PER_MONTH, or null
  /** The honesty label the UI MUST show: these are pay-as-you-go LIST prices, compute only. */
  basis: 'payg-list-compute-only';
}

export interface SizePriceListV1 {
  v: 1;
  region: string;
  sizes: SizePriceV1[];
  /** A single disclosure string the UI renders once near the prices (compute-only + exclusions). */
  disclosure: string;
}

export const SIZE_PRICE_DISCLOSURE =
  'PAYG list price, compute only — excludes OS/data disk, public IP, egress, and any reservation/savings-plan/' +
  'Hybrid-Benefit/enterprise discount, credits, tax, and FX. Spot price is current and varies by region/time. ' +
  'A deallocated VM still bills disk + IP.';

/** 24/7 monthly from an hourly rate (pure). Null in → null out (unknown stays unknown, never 0). */
export function monthly247(hourly: number | null): number | null {
  return hourly === null ? null : Math.round(hourly * HOURS_PER_MONTH * 100) / 100;
}
