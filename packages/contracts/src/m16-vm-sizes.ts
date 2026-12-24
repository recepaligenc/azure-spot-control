// M16 — LIVE VM-size catalog fetched from Azure Resource SKUs (owner directive 2026-07-11: "listeler anlık olarak
// azure sisteminden alınmalı, predefined olmamalı"). Replaces the hardcoded SIZE_CATALOG as the create-form's size
// source. Each size carries its real hardware capabilities (vCPU · RAM · GPU) + spot-eligibility + regional
// availability, read from `Microsoft.Compute/skus` per (subscription, region) and CACHED for 1 day (owner: "1 günlük
// periyotta azure dan alınan liste saklanıp sürekli kullanılabilir"). Type-only; shared by api + web/mock.

/** One VM size as Azure's Resource SKUs report it for a region. Prices are NOT here — with hundreds of sizes the
 *  list is specs-only (cheap, cached); the price for the SELECTED size is fetched separately (one Retail call). */
export interface LiveVmSizeV1 {
  name: string; // e.g. Standard_D2as_v5
  category: VmSizeCategoryV1; // purpose family (derived from the series — the picker groups by this)
  vCpus: number | null; // from the 'vCPUs' capability (null = Azure didn't report it — shown as —, never guessed)
  ramGiB: number | null; // from 'MemoryGB'
  gpus: number | null; // from 'GPUs' capability; 0 = none, > 0 = N-series count, null = Azure omitted it (unknown → shown —)
  maxDataDisks: number | null; // from 'MaxDataDiskCount' — how many data disks the size can attach (disk filter)
  spotCapable: boolean; // 'LowPriorityCapable' === True — can be bought as spot in this region
  restricted: boolean; // Azure returned a restriction for this (subscription, region) — not creatable here
}

/** Azure's documented VM-family purpose categories — what the size is FOR (owner: group the picker by use-case). */
export type VmSizeCategoryV1 =
  | 'general-purpose' // B (burstable) · D · A — balanced: dev boxes, web, small DBs
  | 'compute-optimized' // F · FX — high CPU:mem: batch, CI, game servers, analytics
  | 'memory-optimized' // E · M · Eb — high RAM: large DBs, in-memory caches, SAP
  | 'storage-optimized' // L — high disk IOPS/throughput: big data, NoSQL, DWH
  | 'gpu' // N* (NC/ND/NV/NG) — ML/AI, rendering, visualization
  | 'hpc' // H — high-performance compute / MPI
  | 'confidential' // DC · EC — confidential computing
  | 'other';

/** Human label + one-line "what it's for" per category — shown as the picker's group headings. */
export const VM_SIZE_CATEGORY_META: Record<VmSizeCategoryV1, { label: string; purpose: string }> = {
  'general-purpose': { label: 'General purpose', purpose: 'Balanced CPU/memory — dev boxes, web apps, small databases.' },
  'compute-optimized': { label: 'Compute optimized', purpose: 'High CPU-to-memory — batch, CI, game servers, analytics.' },
  'memory-optimized': { label: 'Memory optimized', purpose: 'High memory — large databases, in-memory caches, SAP.' },
  'storage-optimized': { label: 'Storage optimized', purpose: 'High disk IOPS/throughput — big data, NoSQL, warehouses.' },
  gpu: { label: 'GPU', purpose: 'GPU-accelerated — ML/AI training & inference, rendering, VDI.' },
  hpc: { label: 'High-performance compute', purpose: 'HPC / MPI workloads with fast interconnect.' },
  confidential: { label: 'Confidential', purpose: 'Hardware-isolated confidential computing.' },
  other: { label: 'Other', purpose: 'Uncategorized or specialty sizes.' },
};

/**
 * Derive the purpose category from the Azure size name's series letters — a pure, reality-grounded mapping of
 * Microsoft's documented families. Order matters: the two-letter confidential (DC/EC) families are tested BEFORE the
 * single-letter D/E families they would otherwise fall into.
 */
export function vmSizeCategory(name: string): VmSizeCategoryV1 {
  const prefix = (/^Standard_([A-Za-z]+)/.exec(name)?.[1] ?? '').toUpperCase();
  if (!prefix) return 'other';
  if (prefix.startsWith('N')) return 'gpu'; // NC · ND · NV · NG
  if (prefix.startsWith('H')) return 'hpc';
  if (prefix.startsWith('DC') || prefix.startsWith('EC')) return 'confidential';
  if (prefix.startsWith('L')) return 'storage-optimized';
  if (prefix.startsWith('E') || prefix.startsWith('M')) return 'memory-optimized';
  if (prefix.startsWith('F')) return 'compute-optimized';
  if (prefix.startsWith('B') || prefix.startsWith('D') || prefix.startsWith('A')) return 'general-purpose';
  return 'other';
}

/** The catalog for one region + WHERE it came from (honesty: live vs a 1-day-cached copy vs the static fallback
 *  used when the account has no usable credential / this environment can't reach Azure). */
export interface VmSizeCatalogV1 {
  v: 1;
  region: string;
  source: 'azure-live' | 'cache' | 'static-fallback';
  fetchedAt: string; // ISO — when the underlying Azure list was fetched (for the cache-age disclosure)
  note: string; // human disclosure, esp. for the fallback ("live Azure sizes unavailable — showing a built-in subset")
  sizes: LiveVmSizeV1[];
}

/** The price for ONE selected size (spot + on-demand + 24/7 monthly), fetched on selection. Reuses the m15 shape
 *  fields; null-not-$0 throughout. */
export interface SelectedSizePriceV1 {
  size: string;
  region: string;
  currency: string | null;
  spotHourly: number | null;
  onDemandHourly: number | null;
  onDemandMonthly247: number | null;
  spotCapable: boolean; // echoed so the UI never shows a spot price for a non-spot size
  basis: 'payg-list-compute-only';
}

/** The Azure `LowPriorityCapable` capability value that marks a size as spot-eligible. */
export const AZURE_SPOT_CAPABILITY = 'LowPriorityCapable';
/** Cache freshness window for the live SKU list (owner: 1 day). */
export const VM_SIZE_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
