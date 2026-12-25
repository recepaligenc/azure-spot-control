/**
 * Mock fixtures for the event-source surface — seeded while GATE B1 is still open, deliberately.
 *
 * The DATA is alternative-invariant: whichever concept the owner picks (a drawer, a section above the log, or a
 * Configure mode), it renders the same six capabilities for the same two roles over the same rows. Building it now
 * means the pick is followed by a mock that already works, instead of the pick being followed by fixtures.
 *
 * FAITHFUL TO THE SHIPPED SURFACE, not to what a screen would find convenient (§4.0 real-ahead): a thin mock makes
 * a feature-rich API look stripped, and that hollow rendering is the defect even though no code was deleted. So
 * every state the real API can produce is here — including the ones that are inconvenient to draw:
 *
 *   • a QUIET source that has never received a delivery (`lastDeliveryAt: null`). This is the exact case the
 *     per-source query exists for: filtering the newest 50 org-wide rows client-side reported "nothing arrived"
 *     for it, which is a confident falsehood rather than a gap.
 *   • a source whose deliveries are being REJECTED — the failure an operator is actually hunting.
 *   • a DISABLED source, an `eventgrid-entra` source with no shared secret, and a source pinned to two
 *     subscription names (operations + health, which eviction detection needs both of).
 *   • prerequisites in every verdict including `unknown`, whose `reason` and `failure` are non-null by contract.
 */
import type {
  EventSourceView, EventSourcePrereqV1, EventSourceCreatedV1, IngestAuthMode, EventDeliveryRowV1,
} from '@idlezero/contracts';

const iso = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();

/**
 * A delivery row EXACTLY as the org-admin log returns it — the shared contract, not a local copy. The local type
 * this replaced carried only the list columns, so the detail a row holds (redacted headers, the body preview, what
 * the pipeline did with it) could not be designed against: the mock looked thinner than the API it stands in for
 * (§4.0 real-ahead, 2026-09-19).
 */
export type MockDelivery = EventDeliveryRowV1;

const MS = (minutesAgo: number) => Date.now() - minutesAgo * 60_000;
const at = (ms: number) => new Date(ms).toISOString();
const VM_BOX = '/subscriptions/33333333-3333-3333-3333-333333333333/resourceGroups/dev-rg/providers/Microsoft.Compute/virtualMachines/spot-devbox-orion';

/** One row with every field the real log keeps; `over` supplies what differs between outcomes. */
const delivery = (
  _id: string, endpointId: string, receivedAt: string, httpStatus: number, outcome: EventDeliveryRowV1['outcome'],
  over: Partial<EventDeliveryRowV1> = {},
): EventDeliveryRowV1 => ({
  _id, endpointId, receivedAt, provider: 'azure', httpStatus, outcome,
  headers: {
    values: { 'content-type': 'application/json', 'aeg-event-type': outcome === 'validated' ? 'SubscriptionValidation' : 'Notification', 'aeg-subscription-name': 'spot-evictions' },
    present: { authorization: false, 'x-spot-secret': true },
    droppedCount: 3,
  },
  body: { text: '[{"id":"…","eventType":"Microsoft.Resources.ResourceActionSuccess","subject":"…/virtualMachines/spot-devbox-orion"}]', truncated: false, bytes: 1184 },
  actions: [],
  durationMs: 42,
  ...over,
});
const source = (
  endpointId: string, accountId: string, authMode: IngestAuthMode, over: Partial<EventSourceView> = {},
): EventSourceView => ({
  v: 1,
  endpointId,
  orgId: 'org-demo',
  accountId,
  provider: 'azure',
  subscriptionId: '3f2c1b8a-9d41-4e7f-b6a2-5c8e0d13a947',
  authMode,
  expectedSubscriptionName: null,
  status: 'active',
  createdAt: iso(60 * 24 * 9),
  lastDeliveryAt: iso(4),
  lastValidatedAt: iso(60 * 24 * 9),
  webhookPath: `/ingest/azure/${endpointId}`,
  ...over,
});

export const MOCK_EVENT_SOURCES: EventSourceView[] = [
  // The healthy one, pinned to BOTH topic types — operations says a machine was deallocated, health says why.
  // A SHARED-SECRET source: until 2026-09-19 this was the Entra one, receiving accepted deliveries — something the
  // real build cannot do (Entra validation is not wired; every delivery to such a source is refused). The mock was
  // demonstrating a capability the product does not have.
  source('es_7f31c0a95e4b', 'ac1', 'eventgrid-secret', {
    expectedSubscriptionName: 'spot-operations',
    expectedSubscriptionNames: ['spot-health'],
  }),
  // Registered, wired, and NOTHING has ever arrived. The quiet source the per-source query exists for.
  source('es_2b88d4f10c76', 'ac1', 'eventgrid-secret', {
    createdAt: iso(60 * 26),
    lastDeliveryAt: null,
    lastValidatedAt: null,
    expectedSubscriptionName: 'spot-operations',
  }),
  // Deliveries ARE arriving and are being refused — the state an operator opens this screen to explain.
  source('es_9c05e6ab27d1', 'ac2', 'eventgrid-secret', { lastDeliveryAt: iso(2) }),
  // An Entra source, as the real build has it today: creatable, and refusing every delivery, because token
  // validation is not wired (VERIFIABLE_INGEST_AUTH_MODES). Created, never validated, never delivered to.
  source('es_5e0b19c4d7a3', 'ac3', 'eventgrid-entra', { createdAt: iso(60 * 5), lastDeliveryAt: null, lastValidatedAt: null }),
  // Turned off. Still listed: a source you cannot see is a source you cannot re-enable.
  source('es_4a1d73be5f92', 'ac2', 'hmac-relay', {
    status: 'disabled', lastDeliveryAt: iso(60 * 24 * 3), createdAt: iso(60 * 24 * 40),
  }),
];

/**
 * Deliveries, newest first, ACROSS sources — the org-wide log. Ids are the real minted shape (`evt-` + 24 hex),
 * because a readable stand-in is a value `_id` can never hold and paging brackets comparisons by type.
 */
// The tie is built from ONE timestamp. Two `iso(11)` calls could land a millisecond apart, and then the case the
// keyset cursor exists for (two rows in the same millisecond) was only sometimes in the fixture (2026-09-19).
const TIE = MS(11);
export const MOCK_DELIVERIES: MockDelivery[] = [
  delivery('evt-a41f09c7e2b58d3061f4a927', 'es_9c05e6ab27d1', at(MS(2)), 401, 'rejected', { sourceIp: '192.0.2.14', rejectCode: 'BAD_AUTH', body: { text: '', truncated: false, bytes: 0 }, headers: { values: { 'content-type': 'application/json', 'aeg-event-type': 'Notification' }, present: { 'x-spot-secret': true }, droppedCount: 2 }, actions: [], durationMs: 3 }), // refused before any event was read — nothing to act on
  delivery('evt-b90c31de7f4a26b8054c1e73', 'es_9c05e6ab27d1', at(MS(3)), 401, 'rejected', { sourceIp: '192.0.2.14', rejectCode: 'BAD_AUTH', body: { text: '', truncated: false, bytes: 0 }, headers: { values: { 'content-type': 'application/json', 'aeg-event-type': 'Notification' }, present: { 'x-spot-secret': false }, droppedCount: 2 }, actions: [], durationMs: 2 }),
  delivery('evt-c2e847bf01a95d63c7f20e14', 'es_7f31c0a95e4b', at(MS(4)), 200, 'accepted', { sourceIp: '192.0.2.14', eventsTotal: 1, accepted: 1, deduped: 0, actions: [{ action: 'evicted', vmAzureId: VM_BOX, recordId: 'rec-c2e8' }] }),
  // Two rows sharing a millisecond — the tie the keyset cursor exists to walk without skipping one.
  delivery('evt-d7a1560cb98e34f21d05a6c8', 'es_7f31c0a95e4b', at(TIE), 200, 'accepted', { eventsTotal: 2, accepted: 1, deduped: 1, actions: [{ action: 'started', vmAzureId: VM_BOX, recordId: 'rec-d7a1' }, { action: 'deduped', reason: 'already-applied', vmAzureId: VM_BOX }] }),
  delivery('evt-e33b8a0f6d24971c5e83b0a2', 'es_7f31c0a95e4b', at(TIE), 200, 'accepted', { eventsTotal: 1, accepted: 0, deduped: 1, actions: [{ action: 'deduped', reason: 'already-in-flight', vmAzureId: VM_BOX }] }),
  delivery('evt-f18d24a70c6b93e5820af417', 'es_7f31c0a95e4b', at(MS(38)), 200, 'validated', { body: { text: '[{"eventType":"Microsoft.EventGrid.SubscriptionValidationEvent","data":{"validationCode":"…"}}]', truncated: false, bytes: 402 } }),
  delivery('evt-0a5c9e7d13b8426a0f7c2e91', 'es_7f31c0a95e4b', at(MS(95)), 413, 'rejected', { rejectCode: 'BODY_TOO_LARGE', body: { text: '[{"id":"…","eventType":"Microsoft.Resources.ResourceActionSuccess",…', truncated: true, bytes: 1048577 }, actions: [], durationMs: 9 }),
  delivery('evt-1b6d38f4c27e05a9314bf860', 'es_7f31c0a95e4b', at(MS(140)), 500, 'error', { actions: [], durationMs: 5003 }),
];

/** Prerequisite verdicts per account — including `unknown`, whose reason and failure are non-null by contract. */
export const MOCK_PREREQS: Record<string, EventSourcePrereqV1> = {
  ac1: { v: 1, provider: 'Microsoft.EventGrid', accountId: 'ac1', verdict: 'registered', action: null, reason: null, failure: null, observedAt: iso(1) },
  ac2: {
    v: 1, provider: 'Microsoft.EventGrid', accountId: 'ac2', verdict: 'not-registered',
    action: 'Register the Microsoft.EventGrid resource provider on this subscription, then try again.',
    reason: null, failure: null, observedAt: iso(1),
  },
  ac3: {
    v: 1, provider: 'Microsoft.EventGrid', accountId: 'ac3', verdict: 'unknown',
    action: 'Grant this account read access to the subscription’s resource providers.',
    reason: 'The credential is not authorized to read resource-provider registrations.',
    failure: 'forbidden', observedAt: iso(1),
  },
};

/** What POST returns: the secret is shown ONCE and is never re-fetchable — entra sources have none at all. */
/**
 * A fresh key per call, in the SHAPE the real server mints (`randomBytes(24).toString('base64url')` — 32 URL-safe
 * characters, no prefix). The fixed value this replaced began `sk_live_`, which is a Stripe LIVE secret-key prefix:
 * a demo showing it on screen reads as a leaked payment key, and a secret scanner would rightly flag the repo
 * (2026-09-19). It also never changed, so "rotate" produced the same key it replaced.
 */
const demoKey = () => {
  const abc = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  return Array.from({ length: 32 }, () => abc[Math.floor(Math.random() * abc.length)]).join('');
};
export const mockCreated = (src: EventSourceView): EventSourceCreatedV1 => ({
  v: 1,
  source: src,
  oneTimeSecret: src.authMode === 'eventgrid-entra' ? null : demoKey(),
});
