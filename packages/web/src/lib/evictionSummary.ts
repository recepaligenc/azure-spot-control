import type { AuditEntry } from '@idlezero/contracts';

/** The server returns at most this many rows, org-wide (`listRecentByActions(…, 200)` in mt-saas-feed.module.ts). */
export const EVICTION_HISTORY_LIMIT = 200;
const DAY_MS = 86_400_000;

export interface BoxEvictionSummary {
  /** Evictions of THIS box in the last 30 days, among the rows the server returned. */
  evictions30d: number;
  /**
   * True when the count may be SHORT: the server returned a full page and even its oldest row is inside the 30-day
   * window, so older evictions of this box could exist beyond it. The card then says "at least N" — never a bare N
   * it cannot vouch for.
   */
  atLeast: boolean;
  /** When this box last came back from an eviction, or null when no recovery is in the rows. */
  lastRecoveredAt: string | null;
}

/**
 * Summarise one box's spot history from the org's eviction feed. Rows are matched on the box's Azure resource id
 * (`vmId` on the feed is the audit row's `vmAzureId`), case-insensitively because ARM ids are.
 */
export function boxEvictionSummary(events: AuditEntry[], azureId: string, nowMs = Date.now()): BoxEvictionSummary {
  const id = azureId.toLowerCase();
  const floor = nowMs - 30 * DAY_MS;
  const mine = events.filter((e) => (e.vmId ?? '').toLowerCase() === id);
  const evictions30d = mine.filter((e) => e.action === 'evicted' && new Date(e.createdAt).getTime() >= floor).length;
  const oldest = events.reduce((min, e) => Math.min(min, new Date(e.createdAt).getTime()), Infinity);
  const atLeast = events.length >= EVICTION_HISTORY_LIMIT && oldest >= floor;
  const lastRecoveredAt = mine
    .filter((e) => e.action === 'recovered')
    .reduce<string | null>((latest, e) => (latest === null || new Date(e.createdAt) > new Date(latest) ? e.createdAt : latest), null);
  return { evictions30d, atLeast, lastRecoveredAt };
}
