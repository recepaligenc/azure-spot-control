// M17 — LIVE Azure region list (owner directive 2026-07-11: "azure'un sadece bu kadar region'u mu var?" — the
// curated 5-region CREATE_BOX_REGIONS is a stub; Azure has 60+). Fetched from the subscription's `locations` REST
// endpoint via the account credential and CACHED 1 day (same policy as M16 sizes). Type-only; shared api + web/mock.

/** One deployable Azure region — the code (stored/API value) + its human display name. */
export interface RegionV1 {
  name: string; // e.g. "eastus" (the code the create/pricing APIs use)
  displayName: string; // e.g. "East US" (shown in the picker)
  /** Azure LocationMetadata.geographyGroup, not inferred from a region name. Missing on older cache entries;
   * null means unavailable. A shared geography does not establish latency or data-residency compliance. */
  geographyGroup?: string | null;
}

/** The region list for a subscription + WHERE it came from (live vs 1-day cache vs the built-in static fallback used
 *  when Azure can't be reached / no credential). */
export interface RegionListV1 {
  v: 1;
  source: 'azure-live' | 'cache' | 'static-fallback';
  fetchedAt: string; // ISO
  note: string; // disclosure, esp. for the fallback
  regions: RegionV1[];
}

/** Cache freshness window for the live region list (owner: 1 day, matching the SKU catalog). */
export const REGION_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
