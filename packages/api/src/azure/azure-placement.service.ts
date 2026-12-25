import { Injectable, Logger } from '@nestjs/common';
import { armFetch } from './arm-fetch';
import type { PlacementLevel, PlacementReason } from '@idlezero/contracts';
import { AccountRef } from './azure-credential';
import { AzureComputeService } from './azure-compute.service';
import type { PlacementRow } from './placement-rank';

export interface PlacementResult {
  reason: PlacementReason;
  raw: PlacementRow[];
  /** When Azure gave THIS answer — for a cached answer, the time it was first given, not the time it was read (DA8). */
  answeredAt: number;
}

/** Azure's documented limits for one request (Spot Placement Score, 2025-06-05): up to eight regions, five sizes. */
export const PLACEMENT_MAX_REGIONS = 8;
/** Microsoft recommends caching a result 15–30 minutes: it counts against the subscription's read quota. */
const CACHE_TTL_MS = 15 * 60_000;
const CACHE_MAX = 200;

/**
 * Spot Placement Score (DOMAIN §4 — capacity). Calls the management REST endpoint with the account's own token and
 * DEGRADES with a reason — 'forbidden' / 'unavailable' — rather than fabricating a score.
 *
 * CORRECTED 2026-09-22 against Microsoft's published contract (same-model falsification S2). The first version
 * called `…/locations/spot/placementScores/generate` at a 2024 preview version and read the score as a NUMBER.
 * The documented call is `…/locations/{region}/placementScores/spot/generate?api-version=2025-06-05`, and `score` is a
 * WORD — "High", "Medium", "Low", or "DataNotFoundOrStale" / a restricted-size marker. So every real answer would
 * have read as unknown, the hint would have said "Azure did not say" about our own malformed request, and nothing
 * could ever have succeeded live. The unit tests mocked this seam, which is exactly why they could not see it:
 * a mock written from the same wrong belief agrees with it. Source:
 * https://learn.microsoft.com/rest/api/recommenderrp/spot-placement-scores/post?view=rest-recommenderrp-2025-06-05
 *
 * STILL NOT VERIFIED LIVE: this environment has no Azure sign-in. The shape now matches the documentation; a live
 * call is owner-verify. The account needs the "Compute Recommendations Role" on the subscription.
 */
@Injectable()
export class AzurePlacementService {
  private readonly logger = new Logger(AzurePlacementService.name);
  // Owner-overridable so a documented version change does not need a code change.
  private readonly apiVersion = process.env.SPOT_PLACEMENT_API_VERSION ?? '2025-06-05';
  private readonly cache = new Map<string, { at: number; result: PlacementResult }>();

  constructor(private readonly compute: AzureComputeService) {}

  async getSpotPlacementScores(account: AccountRef, size: string, regions: string[], now = Date.now()): Promise<PlacementResult> {
    const wanted = [...new Set(regions)].slice(0, PLACEMENT_MAX_REGIONS);
    if (wanted.length === 0) return { reason: 'ok', raw: [], answeredAt: now };
    // Keyed by the CREDENTIAL as well as the subscription (falsification F5): an account on the same subscription whose
    // principal lacks the Compute Recommendations Role would get a 403 from Azure, and must not be served another
    // principal's answer instead.
    const key = `${account.tenantId}|${account.spClientId ?? ''}|${account.subscriptionId}|${size}|${[...wanted].sort().join(',')}`;
    const hit = this.cache.get(key);
    // A cached answer is returned in THIS request's region order (F5): the rows used to keep the first asker's order,
    // and ranking is stable, so a tie went to whichever region an earlier user had chosen.
    if (hit && now - hit.at < CACHE_TTL_MS) return { ...hit.result, raw: inRequestOrder(hit.result.raw, wanted) };

    let token: string;
    try {
      token = await this.compute.getManagementToken(account, AbortSignal.timeout(10_000));
    } catch (err) {
      this.logger.warn(`placement token failed for sub ${account.subscriptionId}: ${String(err)}`);
      return { reason: 'unavailable', raw: [], answeredAt: now };
    }

    let res: Response;
    try {
      // The path carries ONE region (the call's location); the regions to score go in the body.
      res = await armFetch(
        `https://management.azure.com/subscriptions/${account.subscriptionId}/providers/Microsoft.Compute/locations/${encodeURIComponent(wanted[0])}/placementScores/spot/generate?api-version=${this.apiVersion}`,
        token,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ desiredLocations: wanted, desiredSizes: [{ sku: size }], desiredCount: 1, availabilityZones: false }),
          signal: AbortSignal.timeout(15_000),
        },
      );
    } catch (err) {
      this.logger.warn(`placement fetch failed for sub ${account.subscriptionId}: ${String(err)}`);
      return { reason: 'unavailable', raw: [], answeredAt: now };
    }

    if (res.status === 403) return { reason: 'forbidden', raw: [], answeredAt: now };
    if (!res.ok) {
      // 429 is Azure's documented rate limit for this API — the cache above is what keeps a form from hitting it.
      this.logger.warn(`placement HTTP ${res.status} for sub ${account.subscriptionId}`);
      return { reason: 'unavailable', raw: [], answeredAt: now };
    }
    const body = (await res.json().catch(() => ({}))) as { placementScores?: unknown };
    // An unrecognised shape must DEGRADE, never crash or imply success: require an actual array.
    if (!Array.isArray(body.placementScores)) return { reason: 'unavailable', raw: [], answeredAt: now };
    const rows = (body.placementScores as Array<Record<string, unknown>>).filter((r) => r && typeof r === 'object');
    const raw: PlacementRow[] = wanted.map((region) => readRegion(region, rows.filter((r) => String(r.region ?? '').toLowerCase() === region.toLowerCase())));
    // A 2xx that said nothing usable about ANY region is not a success — degrade rather than show all unknown as ok.
    if (raw.every((r) => r.level === null && !r.restricted)) return { reason: 'unavailable', raw: [], answeredAt: now };
    const result: PlacementResult = { reason: 'ok', raw, answeredAt: now };
    this.remember(key, result, now);
    return result;
  }

  private remember(key: string, result: PlacementResult, now: number): void {
    if (this.cache.size >= CACHE_MAX) this.cache.delete(this.cache.keys().next().value as string); // oldest first
    this.cache.set(key, { at: now, result });
  }
}

/** The rows for `wanted`, in `wanted`'s order. */
function inRequestOrder(rows: PlacementRow[], wanted: string[]): PlacementRow[] {
  const byRegion = new Map(rows.map((r) => [r.region.toLowerCase(), r]));
  return wanted.map((w) => byRegion.get(w.toLowerCase())).filter((r): r is PlacementRow => r !== undefined);
}

/**
 * One region's answer, from however many rows Azure returned for it (one when regional; one per zone when zonal —
 * the best zone then speaks for the region). A word this code does not recognise is UNKNOWN, never guessed at.
 */
export function readRegion(region: string, rows: Array<Record<string, unknown>>): PlacementRow {
  let level: PlacementLevel | null = null;
  let restricted = rows.length > 0;
  let quotaAvailable: boolean | null = null;
  const order: PlacementLevel[] = ['low', 'medium', 'high'];
  for (const r of rows) {
    const word = String(r.score ?? '').toLowerCase();
    const isRestricted = word.includes('restricted');
    if (!isRestricted) restricted = false;
    if (word === 'high' || word === 'medium' || word === 'low') {
      if (level === null || order.indexOf(word) > order.indexOf(level)) level = word;
    }
    if (typeof r.isQuotaAvailable === 'boolean') quotaAvailable = quotaAvailable === true ? true : r.isQuotaAvailable;
  }
  return { region, level, restricted, quotaAvailable };
}
