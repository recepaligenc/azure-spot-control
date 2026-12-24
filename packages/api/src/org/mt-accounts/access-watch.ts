/**
 * PURE (§3.6) — the "is our access still what the customer granted?" comparison behind the access watch (owner
 * decision D2 = SELF, 2026-09-19).
 *
 * THE DECISION IT IMPLEMENTS. The customer's role is NOT widened to read who has access to what. Instead the account
 * recheck — which already asks Azure "what may this identity do here?" (effective permissions, `probeWriteAccess`),
 * lists the machines (`probeRoleUsable`) and signs in (`probeCredential`) — now runs periodically, and a CHANGE in
 * what it found is reported. Until this, a customer who removed our role learned it only when an action failed in
 * front of them.
 *
 * ONLY DEFINITIVE READINGS COUNT. Every dimension below is either a fact Azure stated (signed in / refused, the machine
 * list answered / was forbidden, an action is permitted / not) or `null`. `null` is "we could not tell this time" — a
 * throttle, a timeout, a probe that could not run — and it NEVER changes the recorded state: the anti-collapse rule
 * that `resolveEffectivePermissions` holds for a verdict, applied to a report. Reporting a timeout as "access removed"
 * would teach the customer to ignore the one message this exists to send.
 */
import type { ToggleableCapabilityKey } from '../../../../contracts/src/capability-intent';

/** The write bundles the recheck verifies — the same three `probeWriteAccess` checks. */
export const WATCHED_WRITE_KEYS = ['power', 'run-command', 'create'] as const satisfies readonly ToggleableCapabilityKey[];

export type AccessDimension = 'sign-in' | 'machine-list' | `write:${(typeof WATCHED_WRITE_KEYS)[number]}`;
export type AccessValue = 'ok' | 'refused';
/** One reading: each dimension definitive, or null when this reading could not tell. */
export type AccessReading = Record<AccessDimension, AccessValue | null>;
/** What has been recorded: only definitive values; a dimension never read definitively is absent. */
export type AccessState = Partial<Record<AccessDimension, AccessValue>>;

export const ACCESS_DIMENSIONS: readonly AccessDimension[] = ['sign-in', 'machine-list', ...WATCHED_WRITE_KEYS.map((k) => `write:${k}` as const)];

/** The fields of an account document this reads — nothing else about the account matters here. */
export interface AccessFields {
  lastTokenOkAt?: Date | null;
  lastError?: string | null;
  lastErrorCategory?: 'auth_failed' | 'transient' | null;
  lastRoleOkAt?: Date | null;
  lastRoleErrorCategory?: 'forbidden' | 'unauthorized' | 'transient' | null;
  writeCheckAt?: Partial<Record<string, Date>>;
  writeCheckDenied?: Partial<Record<string, Date>>;
}

/**
 * The definitive reading an account document carries after a recheck.
 *
 *  · sign-in — only an error Azure itself gave (`auth_failed`) is a refusal. A timeout, a throttle or a probe that
 *    could not run is not evidence (2026-09-22: this read ANY stored error as a refusal, so one slow answer from Azure
 *    told the customer their sign-in was no longer permitted — the exact false news the rule above forbids). A document
 *    written before the category existed reads as inconclusive; the next check writes it. A success stamp with no
 *    error means it worked.
 *  · machine-list — only a FORBIDDEN or UNAUTHORIZED answer is a refusal. A transient error is not evidence, and
 *    `lastRoleOkAt` survives it by design (keep-last-known-good), so the last definitive answer still stands.
 *  · write:* — `writeCheckDenied` / `writeCheckAt` are mutually exclusive per bundle; neither present means the last
 *    check was inconclusive (or the bundle was not checked — `create` needs a resource group).
 */
export function readAccess(doc: AccessFields): AccessReading {
  const reading = {} as AccessReading;
  reading['sign-in'] = doc.lastError
    ? (doc.lastErrorCategory === 'auth_failed' ? 'refused' : null)
    : doc.lastTokenOkAt ? 'ok' : null;
  reading['machine-list'] =
    doc.lastRoleErrorCategory === 'forbidden' || doc.lastRoleErrorCategory === 'unauthorized'
      ? 'refused'
      : doc.lastRoleOkAt ? 'ok' : null;
  for (const k of WATCHED_WRITE_KEYS) {
    reading[`write:${k}`] = doc.writeCheckDenied?.[k] ? 'refused' : doc.writeCheckAt?.[k] ? 'ok' : null;
  }
  return reading;
}

export interface AccessChange {
  dimension: AccessDimension;
  from: AccessValue;
  to: AccessValue;
}

/**
 * Fold a reading into the recorded state and say what changed.
 *
 * A `null` keeps the recorded value. A dimension read definitively for the FIRST time is recorded without being
 * reported — its earlier state is unknown, so "it changed" would be a guess (and on the first run after this shipped,
 * every account's existing gaps would arrive as a burst of false news).
 */
export function foldAccess(recorded: AccessState, reading: AccessReading): { next: AccessState; changes: AccessChange[] } {
  const next: AccessState = { ...recorded };
  const changes: AccessChange[] = [];
  for (const d of ACCESS_DIMENSIONS) {
    const now = reading[d];
    if (now === null) continue;
    const before = recorded[d];
    if (before !== undefined && before !== now) changes.push({ dimension: d, from: before, to: now });
    next[d] = now;
  }
  return { next, changes };
}

const LABEL: Record<AccessDimension, string> = {
  'sign-in': 'sign-in',
  'machine-list': 'listing its machines',
  'write:power': 'starting and stopping machines',
  'write:run-command': 'running commands on machines',
  'write:create': 'creating machines',
};

/** One plain sentence for the audit row and the notification — what the customer lost or got back. */
export function describeAccessChanges(accountName: string, changes: readonly AccessChange[]): string {
  const lost = changes.filter((c) => c.to === 'refused').map((c) => LABEL[c.dimension]);
  const back = changes.filter((c) => c.to === 'ok').map((c) => LABEL[c.dimension]);
  const parts: string[] = [];
  if (lost.length) parts.push(`no longer permitted: ${lost.join(', ')}`);
  if (back.length) parts.push(`working again: ${back.join(', ')}`);
  return `${accountName}: Azure access changed — ${parts.join('; ')}`;
}
