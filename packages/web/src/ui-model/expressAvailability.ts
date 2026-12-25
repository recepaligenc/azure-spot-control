import type { ExpressAvailabilityV1 } from '@idlezero/contracts';

/**
 * The ONE place the web app knows what the server's express-connect readiness answer looks like and what to tell the
 * person when the server says it is not ready.
 *
 * The table is typed `Record<ExpressAvailabilityV1['reason'], …>`, so adding a reason to the contract without adding a row
 * here is a compile error — and the shape check below is derived from the same table, so the two cannot drift.
 * `null` marks the one reason that is not a problem (`ready`): it has no sentence.
 *
 * Each row holds the problem and the request to the administrator WITHOUT the ending: what the person does afterwards
 * depends on where they read it (see `expressUnavailableHint`), and keeping one table means the wording cannot drift.
 */
const UNAVAILABLE_HINT: Record<ExpressAvailabilityV1['reason'], string | null> = {
  ready: null,
  'permission-grants-disabled': 'Automatic Azure permissions are turned off on this server. Ask the application administrator to turn them on',
  'configuration-required': 'Microsoft sign-in is not configured on this server yet. Ask the application administrator to complete the setup',
  'credential-storage-unavailable': 'This server cannot store Azure credentials right now. Ask the application administrator to check the credential storage',
};

/**
 * Returns the value as the contract's availability answer, or null when it is not that shape (not an object, a
 * non-boolean `ready`, or a missing / unknown `reason`). Null means UNKNOWN, never "not ready".
 */
export function readExpressAvailability(value: unknown): ExpressAvailabilityV1 | null {
  if (typeof value !== 'object' || value === null) return null;
  const { ready, reason } = value as Record<string, unknown>;
  if (typeof ready !== 'boolean' || typeof reason !== 'string' || !Object.hasOwn(UNAVAILABLE_HINT, reason)) return null;
  return { ready, reason: reason as ExpressAvailabilityV1['reason'] };
}

/**
 * The sentence for a server that SAID it cannot run the automatic setup, or null. Only an explicit `ready: false` with a
 * known problem reason produces one: unknown (still loading, request failed, unrecognised answer) is `null` and keeps
 * the control usable, because the wizard checks again and "off" is never claimed without the server saying so.
 *
 * `where` picks the ending and is deliberately required: the accounts screen reads the answer once per mounted screen,
 * so it must say "reload this page"; the wizard checks again on every start, so "retry" is right there.
 */
export type ExpressHintPlace = 'screen' | 'wizard';
const ENDING: Record<ExpressHintPlace, string> = { screen: ', then reload this page.', wizard: ', then retry.' };

export function expressUnavailableHint(availability: ExpressAvailabilityV1 | null | undefined, where: ExpressHintPlace): string | null {
  if (!availability || availability.ready) return null;
  if (!Object.hasOwn(UNAVAILABLE_HINT, availability.reason)) return null;
  const problem = UNAVAILABLE_HINT[availability.reason];
  return problem === null ? null : `${problem}${ENDING[where]}`;
}
