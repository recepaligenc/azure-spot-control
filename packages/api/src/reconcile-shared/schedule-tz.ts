import { IANAZone } from 'luxon';
import { TAG } from '../azure/vm-tags';

/**
 * True for any zone luxon can resolve to real times — a named IANA zone ('America/New_York') OR a fixed offset
 * ('+03:00', valid but DST-free). DEFENSIVE: an UNRESOLVABLE tz reaching `DateTime.setZone` yields an INVALID
 * DateTime whose weekday/minutes are NaN, so the worker would converge power at the wrong time. Every tz that
 * reaches nowInZone must pass here first; only NaN-producing garbage ('Mars/Phobos') is rejected. The UI picker
 * offers named IANA zones (DST-aware) — an offset only arrives if hand-set, and is accepted as valid-if-suboptimal.
 */
export function isValidTz(tz: string | undefined | null): tz is string {
  return !!tz && IANAZone.isValidZone(tz);
}

/**
 * The timezone a box's schedule window (openUk/closeUk, historical tag names) is expressed in.
 * Priority (owner decision 2026-07-11 — org default + per-box override):
 *   per-box `scheduleTz` tag  →  org default  →  deployment env default (SCHEDULE_TZ)
 * Only a VALID IANA zone is honoured at each step; a missing/garbage value falls through, so the worker never
 * computes a window in a bad zone. Last resort is 'UTC' (universally valid) rather than a NaN-producing string.
 */
/** The deployment's default schedule zone — the worker's last named fallback. ONE copy (falsification F9: the forecast
 *  used to fall back to UTC where the worker falls back to this). */
export function deploymentScheduleTz(): string {
  return process.env.SCHEDULE_TZ ?? 'Europe/London';
}

export function resolveScheduleTz(tags: Record<string, string> | undefined, ...fallbacks: (string | undefined | null)[]): string {
  const candidates = [tags?.[TAG.scheduleTz], ...fallbacks];
  for (const c of candidates) {
    if (isValidTz(c)) return c;
  }
  return 'UTC';
}
