// M5 — Lifecycle event ingestion (agentless eviction detection) contracts.
// Build authority: design/track-b/m5-event-ingestion-DESIGN.md (Phase-1/GATE-B converged).
// Type-only shapes shared by api + web/mock; neither side owns the other (global §4.0). Every shape
// carries an explicit `v` version field so an additive change is non-breaking and a shape change is a new
// version (design §3.8 / §4). The SPOT failure taxonomy stays DISTINCT here — eviction/maintenance/host-
// failure/external-stop are never collapsed (docs/DOMAIN.md §4).

/**
 * The DISTINCT lifecycle kinds M5 classifies a managed VM's lifecycle fact into (design §6.2). `evicted` is
 * emitted ONLY with POSITIVE spot-preemption evidence — never inferred from caller identity alone; an
 * ambiguous platform deallocate is `unknown-platform-deallocate` (needs-review), NEVER alarmed as evicted.
 */
export type LifecycleKind =
  | 'evicted' // a running spot VM POSITIVELY preempted (a SPOT_PREEMPTION_REASONS reason present + deallocated)
  | 'tool-stopped' // a deallocate by the tool's own bound service principal (our intent path)
  | 'externally-stopped' // a deliberate stop by a customer principal outside the tool (portal/CLI/other SP)
  | 'platform-maintenance' // a maintenance/redeploy/repair-driven reboot/deallocate — NOT an eviction
  | 'host-failure' // Resource Health Unavailable with a host-failure reason — NOT an eviction
  | 'deallocated' // a plain deallocate with no further signal
  | 'started' // a start success → clears evictedAt, audited `recovered`
  | 'deleted' // the VM was deleted
  | 'unknown-platform-deallocate' // a platform-caller deallocate with NO recognizable reason (needs-review, never alarmed)
  | 'unknown'; // anything else unrecognized (low severity, never silently dropped)

export const LIFECYCLE_KINDS: readonly LifecycleKind[] = [
  'evicted', 'tool-stopped', 'externally-stopped', 'platform-maintenance', 'host-failure',
  'deallocated', 'started', 'deleted', 'unknown-platform-deallocate', 'unknown',
] as const;

/** The supported clouds. Azure is real; aws/gcp are MOCKED adapter seams (design §3 / §9). */
export type EventProvider = 'azure' | 'aws' | 'gcp';

/**
 * The versioned internal domain event M5 emits east-west (design §4.2). Today it is carried via the durable
 * per-org `event_records` OUTBOX (NOT a live broker publish — design §3 honesty note); the frozen contract makes
 * the later broker split mechanical. A LifecycleEvent is EMITTED ONLY after the live getManagedVm + nonce gate
 * agree, so `confirmedByApi` is always literally `true` (an unconfirmed event is never emitted as a fact).
 */
export interface LifecycleEventV1 {
  v: 1;
  kind: LifecycleKind;
  orgId: string;
  accountId: string;
  /**
   * v2 cloud-agnostic id of the box the fact concerns (Azure ARM id | AWS instance ARN | GCP full-resource-name).
   * ADDITIVE compat-shim window (M5.3, design F1): every emitter populates `boxResourceId`/`accountScopeId` AND the
   * v1 Azure aliases `vmAzureId`/`subscriptionId` so an existing Azure consumer keeps working; the alias drop is a
   * later breaking wave. Optional here only so a pre-migration fixture remains valid during the shim window.
   */
  boxResourceId?: string;
  /** v2 cloud-agnostic account/subscription the fact concerns (Azure subscriptionId | AWS account | GCP project). */
  accountScopeId?: string;
  /** @deprecated v1 Azure alias of `boxResourceId` — kept for back-compat during the compat-shim window. */
  vmAzureId: string;
  provider: EventProvider;
  occurredAt: string; // ISO — the provider's event time (when it happened in the cloud)
  observedAt: string; // ISO — when M5 confirmed it against the cloud API
  correlationId: string; // opaque per-delivery id (does NOT embed endpointId — design §7/§M8); join via event_records
  confirmedByApi: true; // a fact is emitted ONLY after the live ARM read + nonce gate agree (design §4.2 / §6.3)
}

/** The per-source auth identity at the customer-cloud → vendor edge (design §4.1, PROVIDER-HONEST). */
export type IngestAuthMode =
  | 'eventgrid-entra' // PREFERRED Azure-first: an Entra JWT (issuer+tenant+pinned audience+authorized sender)
  | 'eventgrid-secret' // weaker MVP fallback: a static per-source header secret Event Grid can send
  | 'hmac-relay'; // only behind a customer-side signing relay (GATE-D): one HMAC over the timestamp and the body

/**
 * The authentication modes whose deliveries THIS build can actually verify (2026-09-19).
 *
 * `eventgrid-entra` is absent: live Entra token (JWT/JWKS) validation is not wired — it is owner-gated — so the
 * ingest route refuses every delivery to such a source. A source can still be CREATED in that mode (the route
 * accepts it, for when validation lands), and that is exactly why this list exists: the screen offered Entra as
 * the recommended choice while every delivery to it would have been refused. ONE list, read by the ingest
 * verifier (mt-events.service.ts) and by the screen, so the screen cannot offer a mode the server refuses.
 * When Entra validation is wired, adding it here is the whole change on both sides.
 */
export const VERIFIABLE_INGEST_AUTH_MODES: readonly IngestAuthMode[] = ['eventgrid-secret', 'hmac-relay'];

export type IngestProvider = EventProvider;

/** A registered EventSource as SAFELY VIEWED by the management API — NEVER carries any secret material (T1). */
export interface EventSourceView {
  v: 1;
  endpointId: string; // the opaque, unguessable id that appears in the webhook URL path
  orgId: string;
  accountId: string;
  provider: IngestProvider;
  subscriptionId: string; // the cloud subscription/account this source's events MUST concern
  authMode: IngestAuthMode;
  expectedSubscriptionName: string | null; // the Azure event-subscription / topic this source expects
  /**
   * ADDITIONAL names this source will also accept (2026-08-09).
   *
   * One endpoint legitimately receives from MORE THAN ONE Azure event subscription: operations and health are
   * different topic types, and eviction detection needs both — one says a machine was deallocated, the other says
   * why. Pinning a single name made the product's own required setup impossible: the second subscription's
   * validation handshake was refused 422 SUB_MISMATCH. These are ADDITIONAL to `expectedSubscriptionName`.
   * Additive, so every existing source keeps its meaning.
   */
  expectedSubscriptionNames?: string[] | null;
  status: 'active' | 'disabled';
  createdAt: string; // ISO
  lastDeliveryAt: string | null; // ISO — diagnosability: last time ANY delivery arrived
  lastValidatedAt: string | null; // ISO — when endpoint-ownership validation last succeeded
  webhookPath: string; // the path the customer wires their Event Grid subscription to (e.g. /ingest/azure/<endpointId>)
}

/** The ONE-TIME create response — a shared secret (eventgrid-secret/hmac-relay) is shown EXACTLY once (T1). */
/**
 * What a client sends to register an event source — the REQUEST shape, which lived only as a validator class
 * inside the api until now (2026-08-31).
 *
 * It is here so the form's field order and the wire payload cannot drift apart: the UI-CONSISTENCY canon puts the
 * order in one shared constant, and that constant is only worth having if something fails when a field is added
 * to one side and not the other. A DTO with decorators is not a shape the web can check itself against.
 *
 * Additive: nothing existing changes shape, requiredness, or meaning.
 */
export interface CreateEventSourceRequestV1 {
  accountId: string;
  /**
   * `provider` is NOT here, deliberately. It is SERVER-DERIVED.
   *
   * It used to be a required field, accepted from the caller and stored verbatim while the service read the
   * account's Azure identity to build the credential — so a source could claim `aws` and be an Azure one. The
   * first fix refused the impossible values, which stopped the harm and left the contract still saying the
   * client owns the field. Keeping it as an orderable request key while documenting "derived, no picker" was
   * incoherent, and the review said so (2026-08-31). This route has no client yet, so the honest shape is
   * available at no compatibility cost: the server assigns it, and when the deferred `AccountDoc` v2 lands it is
   * assigned FROM the account instead of from a constant.
   */
  authMode: IngestAuthMode;
  /** Optional hardening: reject deliveries whose `aeg-subscription-name` is not this one. */
  expectedSubscriptionName?: string;
  /** Additional accepted Azure event-subscription names, such as the HealthResources subscription. */
  expectedSubscriptionNames?: string[];
}

export interface EventSourceCreatedV1 {
  v: 1;
  source: EventSourceView;
  // The shared secret, returned ONCE at creation and NEVER re-fetchable. null for `eventgrid-entra` (no shared
  // secret — the UI shows the audience/issuer to configure instead).
  oneTimeSecret: string | null;
}

/** The per-delivery ingest response envelope (single error shape — design §3.5 / §4.1). */
export interface IngestAcceptedV1 {
  ok: true;
  accepted: number; // events recorded (pending/applied) over the batch
  deduped: number; // events that were duplicates of an already-terminal record
}

/** The Event-Grid-schema subscription-validation echo response (known+expected endpoint only — design §4.1). */
export interface IngestValidationV1 {
  validationResponse: string; // the echoed validation code
}

/** The single error envelope every ingest/management failure uses (design §3.5). */
export interface IngestError {
  error: string;
  code:
    | 'BAD_AUTH'
    | 'UNKNOWN_ENDPOINT'
    | 'REPLAY_STALE'
    | 'SUB_MISMATCH'
    | 'BODY_TOO_LARGE'
    | 'RATE_LIMITED'
    | 'MALFORMED_PAYLOAD';
}

/**
 * PREREQUISITE for wiring an Azure event source (evt-4c, additive 2026-08-25).
 *
 * A resource provider must be registered in a subscription before its resources can be created there. If
 * `Microsoft.EventGrid` is not registered, the customer's Event Grid subscription creation fails outright — and the
 * consequence in domain terms is that the WEBHOOK path for eviction detection cannot be established. Detection then
 * falls back to the reconcile worker's polling: slower, but correct, so the failure is degraded rather than silent.
 * Says nothing about capacity, quota, max-price or cost — those are separate concerns.
 */
export type ProviderRegistrationVerdict = 'registered' | 'not-registered' | 'in-progress' | 'unknown';

/**
 * WHY an `unknown` happened, in a BOUNDED vocabulary an operator surface can branch on.
 *
 * Added after review: collapsing a 403 (this credential may not read the subscription — a configuration problem
 * somebody must fix) into the same "could not check" as a transient timeout makes a permanent failure operationally
 * silent. The customer-facing text stays gentle; this is the machine-readable half.
 */
export type PrereqFailureCategory =
  /** ARM itself refused the read (401/403) — a GRANT problem on the subscription. */
  | 'forbidden'
  /** The account's own credential could not be obtained or exchanged — expired secret, wrong tenant, bad cert.
   *  Split from `forbidden` after review: the remedies are different, and "needs Reader" is wrong advice for it. */
  | 'credential-failed'
  /** Azure asked us to slow down (429). Distinct because the right response is to WAIT, not to retry immediately. */
  | 'throttled'
  | 'timeout'
  | 'azure-unavailable'
  | 'request-failed'
  | 'unreadable-answer';

export interface EventSourcePrereqV1 {
  v: 1;
  provider: 'Microsoft.EventGrid';
  accountId: string;
  verdict: ProviderRegistrationVerdict;
  /** What the operator must do, in their words. `null` when nothing is required. */
  action: string | null;
  /** Why we could not tell. NON-NULL exactly when `verdict` is `unknown` — an unknown is never silent. */
  reason: string | null;
  /** The machine-readable half of `reason`. NON-NULL exactly when `verdict` is `unknown`. */
  failure: PrereqFailureCategory | null;
  observedAt: string;
}

/**
 * THE DELIVERY LOG — the org-admin half of the event-source surface (added 2026-09-09 for owner decision D4 = `B`).
 *
 * PURELY ADDITIVE: new declarations only. Nothing existing changes shape, requiredness, meaning, or wire
 * compatibility, and every current consumer can ignore these outright — no enum gains a member and no field
 * changes how anything defaults.
 *
 * WHY IT LIVES HERE. The shape existed only as `IngestDeliveryDoc` inside the api, so the mock layer carried its
 * own hand-written copy of the read-facing fields — and that copy had silently drifted THINNER than the real
 * thing, omitting the headers and body preview. Those two are not incidental: they are the entire reason this
 * endpoint is org-admin only while the source list is not. A screen built against the thin copy would have shown
 * less than the API actually serves and looked complete doing it (§4.0 real-ahead). One shape, imported by both
 * sides, is what stops that recurring.
 */
export type DeliveryOutcomeV1 = 'accepted' | 'validated' | 'rejected' | 'error';

/** Headers as the log keeps them: safe ones verbatim, sensitive ones as presence only, the rest counted. */
export interface RedactedHeadersV1 {
  /** Header name → value, for headers that are safe to keep verbatim. */
  values: Record<string, string>;
  /** Header name → whether it was sent. A VALUE is never recorded here — only that it existed. */
  present: Record<string, boolean>;
  /** How many headers were dropped entirely: neither allowlisted nor presence-tracked. */
  droppedCount: number;
}

/**
 * One thing the ingest pipeline did with a delivery, in order.
 *
 * Mirrors the api's `DeliveryAction` field for field. An earlier draft of this file invented `{kind, detail}`
 * from memory instead of reading it — a contract written from a guess is worse than no contract, because both
 * sides then agree on a shape the server does not send.
 */
export interface DeliveryActionV1 {
  /** What was done: `evicted`, `recovered`, `superseded`, `deduped`, `rejected`, … */
  action: string;
  /** The VM it was done to, when the event named one. */
  vmAzureId?: string;
  /** Why, when the action was a refusal (`sub-mismatch`, `not-managed`, `retry-exhausted`, …). */
  reason?: string;
  /** The durable per-event record this action belongs to, so the two logs join. */
  recordId?: string;
}

/**
 * One row of the delivery log. Read-facing fields only — this is what an org-admin sees, not what is stored.
 *
 * `orgId` is OPTIONAL and its absence is meaningful rather than missing data: a delivery that never resolved to a
 * tenant has no org to attribute it to, which is exactly the case an operator hunting a misconfigured webhook
 * needs to see. Likewise `endpointId` is the raw id for a resolved source and a DIGEST otherwise, so two rows
 * carrying different-looking ids are not necessarily different sources.
 */
export interface EventDeliveryRowV1 {
  _id: string; // the correlation id — the same opaque id the per-event records and the app log carry
  malformedSourceId?: string; // set ONLY when the caller's id was not a correlation id and had to be derived
  orgId?: string; // absent when the delivery never resolved to a tenant
  receivedAt: string; // ISO
  provider: string;
  endpointId: string;
  sourceIp?: string;
  httpStatus: number;
  outcome: DeliveryOutcomeV1;
  rejectCode?: string; // BAD_AUTH | RATE_LIMITED | UNKNOWN_ENDPOINT | BODY_TOO_LARGE | REPLAY_STALE | SUB_MISMATCH …
  headers: RedactedHeadersV1;
  body: { text: string; truncated: boolean; bytes: number };
  eventsTotal?: number;
  accepted?: number;
  deduped?: number;
  actions: DeliveryActionV1[];
  durationMs: number;
}

/**
 * The delivery-log response.
 *
 * `sourceFiltered` is not decoration: without it a caller cannot tell an empty page for ONE source from an empty
 * page across the tenant, and reporting "nothing arrived" for a quiet source on the strength of an org-wide page
 * is a confident falsehood rather than a gap. `scope` says what the rows are attributed to, so a reader never has
 * to assume it.
 */
export interface EventDeliveryPageV1 {
  rows: EventDeliveryRowV1[];
  hasMore: boolean;
  scope: 'tenant-attributed';
  sourceFiltered: boolean;
}
