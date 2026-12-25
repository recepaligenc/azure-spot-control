import type { PlacementLevel, SpotPlacementScore } from '@idlezero/contracts';

/**
 * Pure ranking for spot placement answers (§3.6 domain-pure). Azure's per-region WORD in → ranked list + the best
 * region where capacity is likely out. High and Medium count as likely; Low does not; an unscored region is unknown,
 * never low; a size the region does not offer is its own state and sorts last.
 */
export interface PlacementRow {
  region: string;
  level: PlacementLevel | null;
  restricted: boolean;
  quotaAvailable: boolean | null;
}

const RANK: Record<PlacementLevel, number> = { high: 3, medium: 2, low: 1 };
/**
 * A region where Azure says there is NO spot quota is never "available" and sorts below every region that might work
 * (domain pass DA3, 2026-09-22): "better odds in X" used to point at a region where the start would then fail on
 * quota — capacity and quota are distinct blocks (DOMAIN §4), and a recommendation must survive both. Unknown quota
 * (null) is not a refusal and does not demote.
 */
const noQuota = (r: PlacementRow) => r.quotaAvailable === false;
const rankOf = (r: PlacementRow) => (r.restricted ? -2 : noQuota(r) ? -1 : r.level ? RANK[r.level] : 0);

export function rankPlacement(raw: PlacementRow[]): { scores: SpotPlacementScore[]; best: string | null } {
  const scores: SpotPlacementScore[] = [...raw]
    .sort((a, b) => rankOf(b) - rankOf(a))
    .map((r) => ({
      region: r.region,
      level: r.level,
      restricted: r.restricted,
      quotaAvailable: r.quotaAvailable,
      available: !r.restricted && !noQuota(r) && (r.level === 'high' || r.level === 'medium'),
    }));
  const best = scores.find((s) => s.available)?.region ?? null;
  return { scores, best };
}
