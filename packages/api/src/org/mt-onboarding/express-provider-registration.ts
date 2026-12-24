import type {
  ExpressProviderJournalEntryV1, ExpressProviderResultV1, ProviderObservedStateV1, ProviderRegistrationOutcomeV1,
} from '../../../../contracts/src/m7-express-connect';
import { mergeProviderResult } from '../../../../contracts/src/express-provider-readiness';

/**
 * PURE (§3.6) — GRANT-1 W3: what an Azure answer about a resource provider MEANS, and how successive answers combine.
 *
 * Registration is written with the ADMINISTRATOR's token inside the approved grant (never with the app's own
 * identity), dispatched without waiting for `Registered` (Microsoft advises against blocking on `Registering`), and
 * reconciled rather than exactly-once: registering an already registered namespace is harmless in Azure, so every
 * dispatch is preceded by a read and every answer is recorded.
 *
 * The hostile table for a registration state (§1.6.1 rule 3), each row's disposition: absent body / null / missing
 * field / empty or whitespace string / wrong type → `unreadable` (never a guess either way) · an unrecognised value →
 * `unreadable` · wrong casing → accepted (ARM is not consistent about case).
 */

const STATES: Record<string, ProviderObservedStateV1> = {
  notregistered: 'NotRegistered', registering: 'Registering', registered: 'Registered', unregistering: 'Unregistering',
};

/** ARM's provider record → the observed state. Anything not confidently readable is `unreadable`. */
export function observedStateOf(body: unknown): ProviderObservedStateV1 {
  const value = body && typeof body === 'object' ? (body as { registrationState?: unknown }).registrationState : undefined;
  if (typeof value !== 'string' || !value.trim()) return 'unreadable';
  return STATES[value.trim().toLowerCase()] ?? 'unreadable';
}

/**
 * `Retry-After` in either form (delta-seconds or HTTP-date) → an absolute time, NEVER shortened. The role-write helper
 * (`express-grant-writer.ts` retryAfterMs) caps at 60 s and turns a date into 5 s; a provider deadline must survive
 * intact, so that helper is not reused. Unparseable or absent → null (no deadline recorded, not "now").
 */
export function parseRetryAfter(header: string | null | undefined, now: Date): Date | null {
  if (header == null) return null;
  const text = header.trim();
  if (!text) return null;
  if (/^\d+$/.test(text)) {
    const seconds = Number(text);
    if (!Number.isSafeInteger(seconds)) return null;
    const at = new Date(now.getTime() + seconds * 1000);
    // A huge but "safe" integer still overflows the Date range (±8.64e15 ms): an invalid Date would throw later when
    // serialised and abort the grant. Unrepresentable = no deadline recorded, never a crash.
    return Number.isFinite(at.getTime()) ? at : null;
  }
  // Only the IMF-fixdate form HTTP requires (RFC 9110 §5.6.7). `Date.parse` alone is lenient enough to read "1.5" as
  // the year 2001 and "-5" as a date, which would turn garbage into a confident deadline.
  if (!/^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(text)) return null;
  const at = Date.parse(text);
  return Number.isFinite(at) ? new Date(at) : null;
}

export interface RegisterAnswer {
  outcome: ProviderRegistrationOutcomeV1;
  observedState: ProviderObservedStateV1;
  retryNotBefore: Date | null;
}

/** The answer to `POST …/providers/{ns}/register`. A 2xx's body carries the new state; refusals are told apart. */
export function classifyRegisterAnswer(status: number, body: unknown, retryAfter: string | null, now: Date): RegisterAnswer {
  if (status >= 200 && status < 300) {
    const observedState = observedStateOf(body);
    if (observedState === 'Registered') return { outcome: 'registered', observedState, retryNotBefore: null };
    if (observedState === 'Registering') return { outcome: 'registering', observedState, retryNotBefore: null };
    // Azure accepted the request but said nothing we can read: it MAY be registering. Never "not registered".
    return { outcome: observedState === 'unreadable' ? 'malformed' : 'unknown', observedState, retryNotBefore: null };
  }
  const deadline = parseRetryAfter(retryAfter, now);
  if (status === 401) return { outcome: 'refused-unauthorized', observedState: 'unreadable', retryNotBefore: null };
  if (status === 403) return { outcome: 'refused-forbidden', observedState: 'unreadable', retryNotBefore: null };
  if (status === 409) return { outcome: 'conflict', observedState: 'unreadable', retryNotBefore: deadline };
  if (status === 429) return { outcome: 'throttled', observedState: 'unreadable', retryNotBefore: deadline };
  if (status >= 500) return { outcome: 'unavailable', observedState: 'unreadable', retryNotBefore: deadline };
  return { outcome: 'malformed', observedState: 'unreadable', retryNotBefore: deadline };
}

// The readiness PRECEDENCE rules — merge, confirmed, needs action — live in the shared contracts module so the API and
// the mock layer run ONE copy (build review R6A1-B2: the mock's hand-kept copy had already drifted). Re-exported here
// for the API's existing importers.
export { mergeProviderResult, providerConfirmed, providerNeedsAction } from '../../../../contracts/src/express-provider-readiness';

/**
 * A journal entry as a reading. A `before-dispatch` step is ALWAYS "may have been sent" (R7A-B3); the merge keeps that
 * until a newer entry resolves it — the recorded answer of the request, or a valid reading (R8A-B1: a later entry that
 * read nothing, such as a deferral in a later run, must not turn it back into "not sent").
 */
function readingOf(e: ExpressProviderJournalEntryV1): ExpressProviderResultV1 {
  // The step's own outcome and dispatch are kept as recorded; "may have been sent" is its own part (R10A-B1).
  return { namespace: e.namespace, subscriptionId: e.subscriptionId, observedState: e.observedState,
    outcome: e.outcome, dispatch: e.dispatch,
    ...(e.stage === 'before-dispatch' ? { uncertainSince: e.at } : {}),
    observedAt: e.observedAt, observedBy: e.observedBy, asOf: e.at, ...(e.retryNotBefore ? { retryNotBefore: e.retryNotBefore } : {}),
    // R9: a record that the step stopped WITHOUT sending settles the request that the fenced step left open
    ...(e.stage === 'not-dispatched' ? { settledAt: e.at } : {}) };
}

const keyOf = (r: { subscriptionId: string; namespace: string }) => `${r.subscriptionId.toLowerCase()}|${r.namespace}`;

/**
 * Build review R6A1-B1 / R7A-B2 / R7A-B3 — the provider evidence an attempt leaves behind, for EVERY subscription it
 * touched: what it carried from the setup it resumed, folded with its own journal. One reading per
 * (subscription, namespace) — never filtered to one subscription here, so a resume chain A → B → A still knows A's
 * deadline. A `before-dispatch` step folds as "may have been sent" until a newer entry resolves it (see `readingOf`).
 */
export function providerEvidenceOf(
  carried: readonly ExpressProviderResultV1[] | null | undefined,
  journal: readonly ExpressProviderJournalEntryV1[] | null | undefined,
): ExpressProviderResultV1[] {
  const out = new Map<string, ExpressProviderResultV1>();
  for (const r of carried ?? []) out.set(keyOf(r), mergeProviderResult(out.get(keyOf(r)), r));
  for (const e of journal ?? []) out.set(keyOf(e), mergeProviderResult(out.get(keyOf(e)), readingOf(e)));
  return [...out.values()];
}

/**
 * The readings ONE dispatch decision (or one account's saved readiness) must honour, for `subscriptionId`: `base`
 * (the account's stored readings) merged with the attempt's evidence for that subscription only. A reading for another
 * subscription says nothing about this one, and merging it would replace this one's record and its deadline.
 */
export function foldProviderEvidence(
  base: Readonly<Record<string, ExpressProviderResultV1>>, subscriptionId: string,
  carried: readonly ExpressProviderResultV1[] | null | undefined,
  journal: readonly ExpressProviderJournalEntryV1[] | null | undefined,
): Record<string, ExpressProviderResultV1> {
  const same = (s: string) => s.toLowerCase() === subscriptionId.toLowerCase();
  const out: Record<string, ExpressProviderResultV1> = {};
  for (const [ns, r] of Object.entries(base)) if (same(r.subscriptionId)) out[ns] = r;
  for (const r of providerEvidenceOf(carried, journal)) if (same(r.subscriptionId)) out[r.namespace] = mergeProviderResult(out[r.namespace], r);
  return out;
}

/** R21A-D2: the journal write was REFUSED by its own filter (claim lost, cancellation requested): nothing landed. */
export class ProviderCheckpointRefused extends Error {
  constructor() {
    super('grant claim lost or cancellation requested');
    this.name = 'ProviderCheckpointRefused';
  }
}

/**
 * R21A-D2: the journal write was sent and failed for another reason (a lost connection, a server error): it MAY have
 * landed. The adapter treats it like a timed-out write — it settles a fenced step as known-not-sent and stops recording.
 */
export class ProviderCheckpointUncertain extends Error {
  constructor(readonly causeName: string) {
    super('the provider journal write may or may not have landed');
    this.name = 'ProviderCheckpointUncertain';
  }
}

/** Build review R6A1-B3: a provider-step persistence call did not finish inside the step's remaining time. */
export class ProviderStepDeadline extends Error {
  constructor() {
    super('the provider step ran out of time while recording');
    this.name = 'ProviderStepDeadline';
  }
}

/**
 * Run `work` within `budgetMs`: past it, reject with `ProviderStepDeadline` (the driver's own operation timeout maps to
 * the same). Writes inside `work` must carry the same budget as their database timeout, so nothing is left writing
 * unbounded; a read left running after the deadline has no effect.
 */
export async function withinProviderBudget<T>(work: () => Promise<T>, budgetMs: number | undefined): Promise<T> {
  if (budgetMs === undefined) return work();
  if (!(budgetMs > 0)) throw new ProviderStepDeadline();
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new ProviderStepDeadline()), budgetMs); });
  try {
    return await Promise.race([work(), expired]);
  } catch (err) {
    throw (err as { name?: unknown } | null)?.name === 'MongoOperationTimeoutError' ? new ProviderStepDeadline() : err;
  } finally {
    clearTimeout(timer);
  }
}
