/**
 * PURE domain — the idempotency key derivation (design §6.1) + the hmac-relay replay window.
 *
 * Two keys for two purposes:
 *  - `recordId` = `endpointId:providerEventId` — the PLAINTEXT id of the per-org `o_<orgId>_event_records` row
 *    (inside the isolation boundary, so plaintext ids are fine there).
 *  - `dedupeKey` = sha256(recordId) — the HASH-ONLY global `event_dedupe` barrier id (codex M8): the global
 *    cross-process idempotency index must NOT carry plaintext routing/tenant ids, so it stores only the hash.
 *
 * The fields are joined with a length-prefix so a colon inside one field can never shift the boundary and collide
 * with another (endpoint, providerEventId) pair (a subtle dedupe-collision / cross-event bug otherwise).
 */
import { createHash } from 'node:crypto';

/** The plaintext per-org record id. Length-prefixed join so `("a:b","c") !== ("a","b:c")`. */
export function recordIdOf(endpointId: string, providerEventId: string): string {
  return `${endpointId}:${providerEventId}`;
}

/** A collision-safe canonical form for hashing (length-prefixed, unambiguous boundary). */
function canonical(endpointId: string, providerEventId: string): string {
  return `${endpointId.length}:${endpointId}|${providerEventId.length}:${providerEventId}`;
}

/** The HASH-ONLY global dedupe key — sha256 hex of the canonical (endpointId, providerEventId); leaks no plaintext. */
export function dedupeKeyOf(endpointId: string, providerEventId: string): string {
  return createHash('sha256').update(canonical(endpointId, providerEventId)).digest('hex');
}

/**
 * hmac-relay ONLY (codex M11): is a SIGNED timestamp outside the ±skew window (stale replay / clock-forward)?
 * Direct Event Grid CANNOT freshly sign a timestamp, so the Entra/static paths rely SOLELY on dedupe + ARM-reconcile
 * — `isReplayStale` is never called for them. Fail closed on a non-finite timestamp.
 * @param eventUnixSeconds the signed `x-spot-timestamp`
 * @param nowMs the current time in ms
 * @param skewSeconds the half-window tolerance, in seconds (inclusive at the boundary)
 */
export function isReplayStale(eventUnixSeconds: number, nowMs: number, skewSeconds: number): boolean {
  if (!Number.isFinite(eventUnixSeconds)) return true; // garbage timestamp → fail closed
  const deltaSeconds = Math.abs(nowMs / 1000 - eventUnixSeconds);
  return deltaSeconds > skewSeconds;
}
