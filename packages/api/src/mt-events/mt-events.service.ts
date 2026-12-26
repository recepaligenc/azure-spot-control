import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { classifyAzureLifecycle, type CallerKind, type NormalizedAzureEvent } from './event-classify';
import { reconcileDecision } from './event-reconcile';
import { dedupeKeyOf, recordIdOf, isReplayStale } from './dedupe-key';
import { presentedStaticSecret, verifyStaticSecret, verifyRelayHmac } from './ingest-auth';
import { newCorrelationId, type DeliveryTrace } from './ingest-delivery-log';
import { AzureEventAdapter } from './azure-event-adapter';
import {
  GcpEventAdapter,
  boxResourceIdOf,
  accountScopeIdOf,
  type ProviderEventAdapter,
  type NormalizedProviderEvent,
} from './provider-event-adapter';
// M5.3 — the REAL AWS EventBridge adapter (built + codex-reviewed under providers/aws) replaces the throwing stub in
// the AWS provider slot. Its normalization (EventBridge → NormalizedProviderEvent) is MOCKED-safe (zero live AWS);
// the live AWS ARM/EventBridge wiring + an AWS power-control reconcile read remain GATE-D (unchanged).
import { AwsEventAdapter } from '../providers/aws/aws-event-adapter';
import { awsCallerKind } from '../providers/aws/aws-caller';
import { classifyAwsLifecycle, normalizeEc2PowerState, type NormalizedAwsLifecycle } from '../providers/aws/aws-spot-classify';
import { IngestRateLimiter } from './ingest-rate-limiter';
import { MAX_DRAIN_ATTEMPTS } from './event-drain-claim';
import { VERIFIABLE_INGEST_AUTH_MODES } from '../../../contracts/src/m5-event-ingestion';
import {
  EVENT_SOURCE_REGISTRY,
  DEDUPE_BARRIER,
  EVENT_RECORDS_REPO,
  type EventSourceRegistry,
  type DedupeBarrier,
  type EventRecordsRepo,
  type EventSourceDoc,
  type EventRecordDoc,
} from './event-store';
import { MongoVmsRepo } from '../org/repos/vms.repo';
import { MongoAuditRepo, type AuditDoc } from '../org/repos/audit.repo';
import { MongoAccountsRepo } from '../org/repos/accounts.repo';
import { AzureComputeService } from '../azure/azure-compute.service';
import { MtAzureCredentialFactory } from '../org/mt-reconcile/mt-azure-credential.factory';
import { CryptoService } from '../crypto/crypto.service';
import type { OrgContext } from '../org/org.service';
import type {
  IngestAcceptedV1,
  IngestValidationV1,
  IngestError as IngestErrorShape,
  IngestProvider,
} from '../../../contracts/src/m5-event-ingestion';
import { trustedScopeFromContext } from '../org/trusted-org-scope';
import { ProviderStopCapture } from './stop-runtime/provider-capture';
import { generationOfManagedValue } from '../azure/ownership-names';

/** The typed ingest error (design §3.5 single envelope). Carries the safe code; the controller maps it to a status. */
export class EventIngestError extends Error implements IngestErrorShape {
  constructor(
    public readonly error: string,
    public readonly code: IngestErrorShape['code'],
    public readonly httpStatus: number,
  ) {
    super(error);
    this.name = 'EventIngestError';
  }
}

/** A system OrgContext for M5 writes — the org is DERIVED from the resolved source, NEVER from a session (T3). */
function systemOrgContext(orgId: string): OrgContext {
  return { userId: 'system:event-ingest', orgId, role: 'system:event-ingest' } as unknown as OrgContext;
}

const BODY_MAX_EVENTS = 100; // batch cap (T4) — a delivery beyond this is rejected before any work
const BODY_MAX_BYTES = 256 * 1024; // raw-body cap (T4 / §5.1) — an oversized delivery is rejected (413) before any parse work
// The bounded-retry cap now has ONE definition, in `event-drain-claim.ts`, because the drain worker needs the same
// number to park a record whose drainer keeps dying. A private copy here plus a copy there is how the next
// correction reaches one and not the other (author's-half rule 2 — one canonical rule per contract).
const MAX_ATTEMPTS = MAX_DRAIN_ATTEMPTS;
// resolve a caller app id against the tool's own SP later (M7 onboarding)
// hmac-relay ONLY (§6.1 / codex M11): the signed-timestamp ±skew half-window. 5 min, matching SKEW_MAX_MS (m9) and
// dedupe-key.spec. Non-finite/missing → isReplayStale fails closed (no window → reject, never a silent accept).
const REPLAY_SKEW_SECONDS = 300;

@Injectable()
export class MtEventsService {
  private readonly log = new Logger(MtEventsService.name);
  private readonly namePrefix = process.env.MANAGED_NAME_PREFIX || undefined;
  private readonly rateLimiter = new IngestRateLimiter();
  // The tool's AWS assumed-role NAME (a non-secret identifier set at M7 onboarding) used ONLY to tell OUR stop from a
  // customer's in a CloudTrail caller ARN. Absent (the mocked build / pre-onboarding) → null → caller attribution
  // fails closed to `unknown` (never a false `externally-stopped`). Not a credential — just the role name to match.
  private readonly awsToolRoleMarker = process.env.AWS_TOOL_ROLE_MARKER || null;
  /** Per-provider adapter dispatch (design §3 provider seam). Azure + AWS are REAL (AWS normalization is mocked-safe,
   *  zero live AWS — M5.3); GCP stays the not-wired stub that throws loudly if reached (`provider-event-adapter.ts`),
   *  so a misrouted GCP delivery hits the guard, never another provider's normalization. */
  private readonly adapters: Record<IngestProvider, ProviderEventAdapter> = {
    azure: new AzureEventAdapter(),
    aws: new AwsEventAdapter(this.awsToolRoleMarker),
    gcp: new GcpEventAdapter(),
  };

  constructor(
    @Inject(EVENT_SOURCE_REGISTRY) private readonly registry: EventSourceRegistry,
    @Inject(DEDUPE_BARRIER) private readonly dedupe: DedupeBarrier,
    @Inject(EVENT_RECORDS_REPO) private readonly records: EventRecordsRepo,
    private readonly vmsRepo: MongoVmsRepo,
    private readonly auditRepo: MongoAuditRepo,
    private readonly accountsRepo: MongoAccountsRepo,
    private readonly azure: AzureComputeService,
    private readonly credentials: MtAzureCredentialFactory,
    private readonly crypto: CryptoService,
    // Local opt-in composition; production registration waits for the complete marker/consumer cutover.
    @Optional() private readonly stopCapture?: ProviderStopCapture,
  ) {}

  /**
   * The session-less ingest edge (design §4.1). Resolves the endpoint → source, authenticates by the source's
   * authMode, answers the Event-Grid-schema validation handshake, then fans the batch into N events and processes
   * each INDEPENDENTLY (codex M10). FAILS CLOSED on bad auth / unknown endpoint / sub-mismatch with NO side effect.
   */
  async ingest(
    provider: IngestProvider,
    endpointId: string,
    headers: Record<string, string | undefined>,
    parsedBody: unknown,
    rawBody: Buffer,
    /**
     * Optional delivery-log scratchpad. Filled in as the delivery progresses so the controller can write ONE row
     * even when a gate below throws. Optional so every existing caller and unit test is unchanged.
     */
    trace?: DeliveryTrace,
    /** The correlation id, when the caller already minted one for the log row. Keeps the two records joinable. */
    presetCorrelationId?: string,
  ): Promise<IngestAcceptedV1 | IngestValidationV1> {
    const correlationId = presetCorrelationId ?? newCorrelationId(); // OPAQUE — never embeds the endpointId (codex M8)

    // T4 — per-endpoint rate limit BEFORE any DB read/auth/ARM work; a flood does zero expensive work, returns 429.
    //       Keyed by the raw endpointId from the URL so an unknown-endpoint flood is also bounded (no DB hit per req).
    if (!this.rateLimiter.check(endpointId)) {
      throw new EventIngestError('rate limited', 'RATE_LIMITED', 429);
    }

    // T4 / §5.1 — reject an oversized raw body BEFORE auth/parse work (a DoS via a giant body does zero expensive work).
    //   Checked on the raw bytes so it bounds memory/CPU regardless of how the parsed shape looks.
    if (rawBody.length > BODY_MAX_BYTES) {
      throw new EventIngestError('payload too large', 'BODY_TOO_LARGE', 413);
    }

    const source = await this.resolveActiveSource(endpointId); // throws UNKNOWN_ENDPOINT (generic, no leak — T7)

    // Attribute the delivery to its tenant HERE — before authentication, so a rejected delivery is still logged
    // against the account it was aimed at. "Someone is pushing bad signatures at YOUR endpoint" is the diagnostic;
    // a 401 filed under no tenant tells the owner nothing about which account to look at.
    if (trace) {
      trace.resolved = true;
      trace.orgId = source.orgId;
    }

    // The URL provider segment MUST match the source's registered provider — a delivery to /ingest/aws/<azure-endpoint>
    // (or vice-versa) is a misroute and is rejected generically (no leak), never run through the wrong adapter (T3/T7).
    if (provider !== source.provider) {
      throw new EventIngestError('not found', 'UNKNOWN_ENDPOINT', 404);
    }
    const adapter = this.adapters[source.provider]; // AWS/GCP throw loudly (mocked seam) — never silent Azure parse

    // T1 — authenticate the WHOLE delivery once; fail closed before any record/ARM/org work
    if (!this.verifyDeliveryAuth(source, headers, rawBody, correlationId)) {
      this.log.warn(`ingest.rejected auth correlationId=${correlationId}`); // OPAQUE id only — no endpoint/vm in global log
      throw new EventIngestError('unauthorized', 'BAD_AUTH', 401);
    }

    // hmac-relay ONLY: the timestamp, covered by the signature checked above (SEC-P2-017), gives per-delivery freshness — a stale replay (outside ±skew) is 409
    // (design §4.1/§6.1). Direct Event Grid (entra/secret) CANNOT freshly sign a timestamp, so it has NO window —
    // its anti-replay rests SOLELY on the dedupe barrier + ARM reconcile (codex M11), never wrongly 409'ing a
    // legitimate hours-late redelivery.
    if (
      source.authMode === 'hmac-relay' &&
      isReplayStale(Number(headers['x-spot-timestamp']), Date.now(), REPLAY_SKEW_SECONDS)
    ) {
      throw new EventIngestError('replayed or stale event', 'REPLAY_STALE', 409);
    }

    // Event-Grid-schema subscription-validation handshake (known+expected endpoint only — T7)
    const validationCode = adapter.extractValidationCode(parsedBody);
    if (validationCode !== null) {
      if (!this.subscriptionNameMatches(source, headers, parsedBody)) {
        throw new EventIngestError('subscription mismatch', 'SUB_MISMATCH', 422);
      }
      await this.registry.markValidated(endpointId, new Date());
      return { validationResponse: validationCode };
    }

    // T7 — each NOTIFICATION delivery (not just the validation handshake) must carry the source's bound
    //   `aeg-subscription-name`; a leaked URL alone must not let an attacker push events under an arbitrary topic
    //   (design §4.1 / §5 T7). This is a DELIVERY-level binding (the header applies to the whole POST), so a mismatch
    //   fails the whole delivery once — distinct from the PER-EVENT payload subscriptionId reject inside processEvent.
    if (!this.subscriptionNameMatches(source, headers, parsedBody)) {
      throw new EventIngestError('subscription mismatch', 'SUB_MISMATCH', 422);
    }

    // Normalize + cap the batch BEFORE the `markDelivery` registry write — an oversized batch (413) must do ZERO
    //   side-effecting work (not even a metadata `lastDeliveryAt` touch) on a rejected delivery (T4 / §5.1 ordering).
    const batch = adapter.normalizeBatch(parsedBody);
    if (batch.length > BODY_MAX_EVENTS) {
      throw new EventIngestError('payload too large', 'BODY_TOO_LARGE', 413);
    }

    await this.registry.markDelivery(endpointId, new Date());

    let accepted = 0;
    let deduped = 0;
    for (const ev of batch) {
      const outcome = await this.processEvent(source, ev, correlationId, trace);
      if (outcome === 'accepted') accepted++;
      else if (outcome === 'deduped') deduped++;
      // 'rejected' events neither count as accepted nor block the rest of the batch (codex M10)
    }
    if (trace) {
      trace.eventsTotal = batch.length;
      trace.accepted = accepted;
      trace.deduped = deduped;
    }
    return { ok: true, accepted, deduped };
  }

  /** The CloudEvents OPTIONS abuse-protection handshake (codex M6/R2-M2): grant the origin ONLY for a known+active
   *  endpoint (the 128-bit URL endpointId IS the binding). Returns null → the controller answers 404, no header echo. */
  async optionsValidate(
    provider: IngestProvider,
    endpointId: string,
    requestOrigin: string,
  ): Promise<{ allowedOrigin: string; allowedRate: number } | null> {
    const source = await this.registry.findById(endpointId);
    // The URL provider segment MUST match the source's registered provider — an OPTIONS to /ingest/aws/<azure-id>
    // is a misroute and is denied with the SAME generic null (→ 404) as an unknown endpoint, no header echo (T7).
    if (!source || source.status !== 'active' || source.provider !== provider) return null;
    await this.registry.markValidated(endpointId, new Date());
    return { allowedOrigin: requestOrigin, allowedRate: 100 };
  }

  // ── internals ──────────────────────────────────────────────────────────────────────────────────────────────

  private async resolveActiveSource(endpointId: string): Promise<EventSourceDoc> {
    const source = await this.registry.findById(endpointId);
    // unknown vs disabled both return the SAME generic error — no existence leak (T7)
    if (!source || source.status !== 'active') {
      throw new EventIngestError('not found', 'UNKNOWN_ENDPOINT', 404);
    }
    return source;
  }

  /** Verify the delivery against the source's authMode (design §4.1). Entra-JWT validation (claims) is a thin edge
   *  concern that needs a JWKS — for the mocked build the static-secret + relay-HMAC paths are fully wired; an
   *  eventgrid-entra source without a verified token fails closed here (live Entra wiring is GATE-D). */
  private verifyDeliveryAuth(source: EventSourceDoc, headers: Record<string, string | undefined>, rawBody: Buffer, correlationId: string): boolean {
    // The shared list decides, before any mode-specific code: a mode this build cannot verify refuses, whatever a
    // later edit to the branches below might accidentally allow — and the screen reads the SAME list.
    if (!VERIFIABLE_INGEST_AUTH_MODES.includes(source.authMode)) return false;
    try {
      if (source.authMode === 'eventgrid-secret') {
        const presented = presentedStaticSecret(headers);
        const expected = this.crypto.decrypt(source.ingestSecretEnc);
        if (verifyStaticSecret(expected, presented)) return true;
        // accept the previous secret during a rotation overlap (§6.4)
        if (source.prevSecretEnc) return verifyStaticSecret(this.crypto.decrypt(source.prevSecretEnc), presented);
        return false;
      }
      if (source.authMode === 'hmac-relay') {
        const signedBy = (key: string) => verifyRelayHmac(rawBody, headers['x-spot-timestamp'], headers['x-spot-signature'], key);
        if (signedBy(this.crypto.decrypt(source.ingestSecretEnc))) return true;
        return source.prevSecretEnc ? signedBy(this.crypto.decrypt(source.prevSecretEnc)) : false;
      }
      // eventgrid-entra: live JWT/JWKS validation is GATE-D (no live token here) → fail closed in the mocked build
      return false;
    } catch {
      // a decrypt failure / malformed verifier material is an OPERATOR/CONFIG corruption, NOT an attacker bad-auth —
      // distinguish it in the log (a sustained run of these on one source = a corrupt secret needing attention, §3.7)
      // while STILL failing closed. No secret/ciphertext is ever logged (§5.3), AND no endpointId is leaked into a
      // GLOBAL log line — only the OPAQUE correlationId (design §7 / codex M8/R2-M5); the endpointId→correlationId
      // mapping lives inside the per-org event_records row, so a corrupt-secret incident is still traceable there.
      this.log.error(`ingest.auth verifier-material-corrupt correlationId=${correlationId} authMode=${source.authMode}`);
      return false;
    }
  }

  /**
   * The source's expected subscription name must match the delivery (T7 — a leaked URL can't bind an arbitrary topic).
   * Event Grid sends the bound subscription name in the `aeg-subscription-name` HTTP header on EVERY notification (and
   * on the validation POST), so the HEADER is the authoritative binding; the body fallback (`data[0].aeg-subscription-name`)
   * covers a relay/test that places it in the payload instead. A pinned source with NEITHER present fails closed (a
   * delivery that can't prove the bound topic is rejected, not waved through).
   */
  private subscriptionNameMatches(source: EventSourceDoc, headers: Record<string, string | undefined>, parsedBody: unknown): boolean {
    /**
     * ANY of the accepted names, not one.
     *
     * A single endpoint receives from MORE THAN ONE Azure event subscription by necessity: operations and health are
     * separate topic types, and eviction detection needs both — one reports the deallocation, the other the reason.
     * Pinning exactly one name made the second subscription impossible to create (its validation handshake was
     * refused 422 SUB_MISMATCH against live Azure, 2026-08-09), so the product's own design could not be configured.
     * This check is a MISROUTE guard, not the authentication — that is the 128-bit endpoint id plus the per-source
     * secret — so widening it to a set loses nothing.
     */
    const accepted = [source.expectedSubscriptionName, ...(source.expectedSubscriptionNames ?? [])]
      .filter((n): n is string => typeof n === 'string' && n.trim() !== '');
    if (accepted.length === 0) return true; // not pinned → no name check (the unguessable endpointId is the binding)
    const fromHeader = headers['aeg-subscription-name'];
    const fromBody = Array.isArray(parsedBody) && parsedBody[0] && typeof parsedBody[0] === 'object'
      ? (parsedBody[0] as { data?: Record<string, unknown> })?.data?.['aeg-subscription-name']
      : undefined;
    const name = fromHeader ?? (typeof fromBody === 'string' ? fromBody : undefined);
    /**
     * CASE-INSENSITIVE, because ARM resource names are (measured against live Azure, 2026-08-09).
     *
     * A subscription created as `spot-schema-probe` is delivered by Event Grid with
     * `aeg-subscription-name: SPOT-SCHEMA-PROBE` — Azure upper-cases it. The original `===` therefore could not
     * match anything a human had typed, and the very first handshake with real Azure failed 422 SUB_MISMATCH: the
     * event subscription could not be created AT ALL. Every customer pinning a name would have hit it, and the
     * symptom Azure reports is only "webhook validation handshake failed", which points at TLS or reachability —
     * not at a string comparison two layers inside our service.
     *
     * Comparing case-insensitively is not a loosening: ARM treats names differing only in case as THE SAME
     * resource, so a case-sensitive compare was rejecting a name Azure considers identical. The security of this
     * route does not rest here in any case — the 128-bit endpoint id in the URL plus the per-source secret are the
     * authentication (design §4.1); this check is a MISROUTE guard, and the name is not secret material.
     */
    if (typeof name !== 'string') return false;
    const got = name.trim().toLowerCase();
    return accepted.some((n) => n.trim().toLowerCase() === got);
  }

  /**
   * Process ONE event independently: validate → sub-match → ack barrier (record + dedupe) → drain (classify →
   * ARM read + nonce gate → org write → terminal). Returns 'accepted' | 'deduped' | 'rejected'. NEVER throws for a
   * per-event problem — a bad event in a batch must NOT block the others (codex M10): a per-event payload
   * subscription mismatch is a per-event `rejected:sub-mismatch`, NOT a thrown delivery abort. The delivery-level
   * misroute (a forged `aeg-subscription-name` header) is rejected once at the edge (subscriptionNameMatches), §4.1.
   */
  private async processEvent(
    source: EventSourceDoc,
    ev: NormalizedProviderEvent,
    correlationId: string,
    trace?: DeliveryTrace,
  ): Promise<'accepted' | 'deduped' | 'rejected'> {
    // v2 contract — read the cloud-agnostic id (falls back to the v1 Azure alias during the compat-shim window).
    const boxResourceId = boxResourceIdOf(ev);
    if (ev.malformed || !ev.providerEventId || !boxResourceId) {
      // The commonest silent failure in a webhook integration: the events ARRIVE and are dropped as unusable. Saying
      // WHICH part was missing turns "nothing happens" into a fixable fact.
      /**
       * "Not about a VM" is NOT "malformed", and conflating them ruins the log (observed against live Azure,
       * 2026-08-09).
       *
       * A subscription scoped to a resource group receives EVERY resource event in it — tag writes, storage
       * changes, the event subscription's own creation. Those are perfectly well-formed Azure events that simply do
       * not concern a machine, and we correctly ignore them. Filing them as `malformed` means the ordinary,
       * expected traffic buries the rare genuinely-broken payload, and an operator reading the log concludes Azure
       * is sending garbage when it is sending exactly what was asked for.
       *
       * This only changes the RECORDED REASON — the event is dropped either way, so no behaviour moves.
       */
      const looksLikeArmId = /^\/subscriptions\/[^/]+\//i.test(boxResourceId ?? '');
      trace?.actions.push({
        action: 'ignored',
        reason: !ev.providerEventId ? 'no-event-id'
          : !boxResourceId ? 'no-resource-id'
          : looksLikeArmId ? 'not-a-vm-event' // an ordinary Azure event about something other than a machine
          : 'malformed',
        vmAzureId: boxResourceId ?? undefined,
      });
      return 'rejected'; // T6 — never builds a collection name / classifies a malformed event
    }

    const recordId = recordIdOf(source._id, ev.providerEventId);
    const key = dedupeKeyOf(source._id, ev.providerEventId);

    // ── the ACK BARRIER (codex R2-B1): write the durable per-org record (the normalized work item) FIRST, THEN claim
    //    the global dedupe hash — record-BEFORE-hash so a crash between the two never leaves a hash with no work item
    //    (the own-drain could not reconstruct it otherwise). `records.insert` is idempotent on recordId, so a
    //    re-enqueue PRESERVES the prior `attempts` (`$setOnInsert`); this insert never resets a held record to 0.
    const eventAt = ev.eventTime ? new Date(ev.eventTime) : null;
    const occurredAt = eventAt && Number.isFinite(eventAt.getTime()) ? eventAt : null;
    const record: EventRecordDoc = {
      _id: recordId, orgId: source.orgId, endpointId: source._id, accountId: source.accountId,
      providerEventId: ev.providerEventId, normalized: ev as unknown as Record<string, unknown>,
      // `vmAzureId` on the durable record is the cloud-agnostic box id (the v1 column name kept for back-compat; for an
      // AWS source it holds the instance ARN). The audit/mirror writes below stamp this same id.
      vmAzureId: boxResourceId, occurredAt,
      receivedAt: new Date(), attempts: 0, state: 'pending', confirmedByApi: false, correlationId,
      ...(this.stopCapture && source.provider === 'azure' ? { stopCapturePending: true } : {}),
    };
    await this.records.insert(source.orgId, record); // idempotent on recordId (preserves attempts on re-insert)

    // ── the dedupe `claim` insert IS the CAS barrier that decides WHO drains (codex round-2 concurrency fix).
    //    Winning `'inserted'` = this call owns the FIRST decision and drains inline. `'duplicate-terminal'` = a prior
    //    decision is final → true no-op. `'duplicate-pending'` = the work is ALREADY in flight (a concurrent delivery
    //    or a crashed prior attempt) — this call MUST NOT re-drain inline, or two callers both classify→ARM→append the
    //    SAME fact before either reaches terminal (the double-audit race). It is RE-ENQUEUED (the durable pending
    //    record persists; the lease drain — or the owning in-flight call — completes it), never silently dropped.
    const claim = await this.dedupe.claim(key, source.orgId);
    if (claim === 'duplicate-terminal' || claim === 'duplicate-pending') {
      // Distinguish the two in the log even though both answer 'deduped' to the caller: "already decided" and
      // "already in flight" look identical from outside and have completely different causes (a genuine Event Grid
      // redelivery vs two deliveries racing).
      trace?.actions.push({
        action: 'deduped',
        reason: claim === 'duplicate-terminal' ? 'already-applied' : 'already-in-flight',
        vmAzureId: boxResourceId,
        recordId,
      });
      return 'deduped'; // already enqueued/in-flight — do not race a second drain
    }

    // T3 — the event's account scope MUST equal the source's bound subscription/account. A mismatch is a per-event
    //   REJECT (not a thrown abort): it terminates THIS record and leaves the rest of the batch untouched (codex M10).
    const eventScopeId = accountScopeIdOf(ev);
    if (eventScopeId && eventScopeId !== source.subscriptionId) {
      await this.terminal(source.orgId, recordId, key, 'rejected', 'sub-mismatch', record);
      trace?.actions.push({ action: 'rejected', reason: 'sub-mismatch', vmAzureId: boxResourceId, recordId });
      return 'rejected';
    }

    // ── this call won the claim (`'inserted'`) → it OWNS the drain. Load the durable record (it carries the
    //    authoritative `attempts` across re-enqueues) and drain it. The FSM stays idempotent, so even if a future
    //    lease worker also drains a re-enqueued record, the org-write (setEvicted set-to-value + the audit dedupe
    //    key) converges without a lost update — but only ONE inline drain races per delivery now.
    const durable = (await this.records.get(source.orgId, recordId)) ?? record;
    await this.drainRecord(source, ev, durable, key);

    // Derive WHAT WAS DONE from the record's own final state rather than threading a trace through drainRecord →
    // terminal. The record is the authority on its outcome, so reading it back cannot drift from what actually
    // happened — whereas a parallel trace passed down four call levels is a second copy of the truth waiting to
    // disagree with the first. Cost: one extra read per event, and ONLY when a delivery log is being written.
    if (trace) {
      const finalDoc = await this.records.get(source.orgId, recordId);
      trace.actions.push({
        action: finalDoc?.state === 'applied' ? (finalDoc.kind ?? 'applied') : (finalDoc?.state ?? 'pending'),
        reason: finalDoc?.rejectReason ?? undefined,
        vmAzureId: boxResourceId,
        recordId,
      });
    }
    return 'accepted';
  }

  /**
   * Drain ONE already-durable record — the drain worker's entry point (F03).
   *
   * WHY THIS EXISTS AS A PUBLIC SEAM. `ingest` drains inline only when it WINS the dedupe claim, and nothing hands
   * that right on when the winner fails to reach a terminal state. This is how a second owner picks the same record
   * up later, and it deliberately re-uses the very same `drainRecord` the inline path uses rather than reproducing
   * the FSM: two implementations of "what this event means" would drift, and one of them would be the one running
   * in production at 3am.
   *
   * The `normalized` field IS the durable work item (design §2.1a) — the delivery that carried it is long gone, so
   * the record is the only remaining copy of the event. Nothing is re-authenticated here and nothing should be: the
   * inbound auth decision was made when the delivery was accepted; this is stored work, not new input.
   */
  async drainStoredRecord(record: EventRecordDoc): Promise<'drained' | 'parked-source-gone'> {
    const source = await this.registry.findById(record.endpointId);
    if (!source) {
      /**
       * The routing source is gone, so `subscriptionId`, the bound account and the provider cannot be recovered and
       * this record can NEVER be drained. Parking it terminal is the honest outcome: leaving it pending would
       * recreate exactly the forever-pending row F03 is about, one cause further along.
       */
      await this.parkRecord(record, 'source-deleted');
      return 'parked-source-gone';
    }
    /**
     * TENANT RE-CHECK AT THE BOUNDARY (§5.2). Nothing today re-points an endpoint at another org, so this can only
     * fire on corruption — which is exactly why it is here rather than assumed: `drainRecord` derives its whole
     * write context from `source.orgId`, so a disagreement would apply one tenant's event inside another's data.
     * Parking is written against the RECORD's own org, which is the collection it actually lives in.
     */
    if (source.orgId !== record.orgId) {
      await this.parkRecord(record, 'source-org-mismatch');
      return 'parked-source-gone';
    }
    /**
     * A `disabled` source is deliberately NOT a reason to refuse here, and the decision is written down because an
     * unexamined omission reads exactly like a considered one. `status` gates INBOUND deliveries; this record was
     * already authenticated and accepted when it arrived. Draining it completes work the system promised; parking
     * it would discard a customer's eviction fact because an operator later closed the door behind it.
     */
    const ev = record.normalized as unknown as NormalizedProviderEvent;
    await this.drainRecord(source, ev, record, dedupeKeyOf(record.endpointId, record.providerEventId));
    return 'drained';
  }

  /**
   * Park a record terminal WITHOUT draining it, and settle its dedupe row with it.
   *
   * Both halves matter: a terminal record with a still-`pending` dedupe row would answer the next redelivery
   * "already in flight" forever, which is a second shape of the same leak.
   */
  async parkRecord(record: EventRecordDoc, reason: 'retry-exhausted' | 'source-deleted' | 'source-org-mismatch'): Promise<void> {
    this.log.warn(`ingest.drain parked correlationId=${record.correlationId} reason=${reason} attempts=${record.attempts}`);
    await this.terminal(
      record.orgId, record._id, dedupeKeyOf(record.endpointId, record.providerEventId),
      'rejected', reason, record,
    );
  }

  /** Lease + process one record: classify → ARM read + EXPLICIT nonce gate → reconcileDecision → org write → terminal. */
  private async drainRecord(source: EventSourceDoc, ev: NormalizedProviderEvent, record: EventRecordDoc, dedupeKey: string): Promise<void> {
    const ctx = systemOrgContext(source.orgId);
    if (record.stopCapturePending && (!this.stopCapture || record.decidedState)) {
      throw new Error('Durable cause capture must finish before lifecycle effects');
    }
    if (this.stopCapture && source.provider === 'azure' && !record.stopCapturePending && !record.stopCapture) {
      throw new Error('Legacy Azure work requires explicit cutover migration');
    }
    /**
     * A DECISION ALREADY TAKEN IS NOT RE-TAKEN (L04).
     *
     * A record carrying `decidedState` is one whose owner committed an outcome and then failed to finish applying
     * it — a crash, an exception, a lost lease. Its consequences are outstanding, not its question. Re-running
     * the classifier here would let a second pass reach a DIFFERENT answer from a later ARM read and quietly
     * replace a decision that was already settled and fenced, which is the very thing the claim exists to
     * prevent. So the decision is honoured and only its consequences are re-applied; they are idempotent by
     * construction — the eviction stamp carries `occurredAt`, the audit row a deterministic id.
     */
    if (record.decidedState) {
      await this.completeDecidedRecord(ctx, source, ev, record, dedupeKey);
      return;
    }
    // the account whose creds reconcile this event (the bound account — never the payload's claim)
    const account = await this.accountsRepo.get(ctx, source.accountId);
    if (!account) {
      await this.terminal(source.orgId, record._id, dedupeKey, 'rejected', 'not-managed', record);
      return;
    }

    // ── AWS (M5.3): the EventBridge delivery is NORMALIZED + CLASSIFIED by the real adapter (mocked-safe, zero live
    //    AWS), but the reconcile-against-API confirmer (an AWS DescribeInstances power-control read under the bound
    //    role's creds + the EC2-tag nonce gate) is GATE-D — it is NOT wired into mt-events (which holds only the
    //    Azure ARM seam). Per the fail-closed rule (codex B3), a fact is NEVER applied unconfirmed, so an AWS event
    //    HOLDs (record stays pending, nothing written to vms/audit) until the live AWS confirmer lands at GATE-D. This
    //    keeps the AWS path zero-live AND never relabels/misroutes it through the Azure ARM read. The Azure path below
    //    is unchanged (behavior-preserving).
    if (source.provider === 'aws') {
      await this.drainAwsRecord(ev, record, dedupeKey, source.orgId);
      return;
    }

    // resolve the caller kind for the deallocate split (tool-sp vs customer vs platform)
    const callerKind = this.resolveCallerKind(ev.callerAppId, account.spClientId);

    const stopHistory = record.stopCapturePending && this.stopCapture
      ? await this.stopCapture.prepareHistory(ctx, account, boxResourceIdOf(ev)) : null;
    // FRESH ARM read under the BOUND account's creds (the seam; mocked in tests, GATE-D live)
    let live: Awaited<ReturnType<AzureComputeService['getManagedVm']>> = null;
    try {
      const rg = resourceGroupOf(ev.vmAzureId);
      const name = vmNameOf(ev.vmAzureId);
      if (rg && name) live = await this.azure.getManagedVm((await this.credentials.toAccountRef(trustedScopeFromContext(ctx), account)) as never, rg, name);
    } catch {
      this.log.warn(`ingest.reconcile arm-unreachable correlationId=${record.correlationId}`); // OPAQUE id only (codex R2-M5)
      live = null; // treated as unreachable → HOLD (codex B3)
    }

    const normalized: NormalizedAzureEvent = {
      operation: ev.operation, status: ev.status, resourceHealthReason: ev.resourceHealthReason,
      callerKind, vmPriority: live?.priority ?? '', vmEvictionPolicy: live?.evictionPolicy ?? null,
      livePowerState: live?.powerState ?? '',
    };
    const kind = classifyAzureLifecycle(normalized);

    const decision = reconcileDecision({
      kind,
      payloadVmAzureId: ev.vmAzureId,
      sourceSubscriptionId: source.subscriptionId,
      accountSubscriptionId: account.subscriptionId,
      accountNonce: account.spOrgNonce,
      namePrefix: this.namePrefix,
      live: live ? { azureId: live.azureId, name: live.name, tags: live.tags, priority: live.priority, powerState: live.powerState } : null,
    });

    if (decision.outcome === 'hold') {
      // never apply a fact unconfirmed — leave the record PENDING for a later drain / the worker backstop (codex B3).
      const attempts = record.attempts + 1;
      if (attempts >= MAX_ATTEMPTS && !record.stopCapturePending) {
        // BOUNDED retry (§6.1): a record HELD this many times (ARM persistently unreachable) is parked TERMINAL so the
        //   work-queue never leaks a forever-pending row. The reconcile worker's own gated pass remains the backstop —
        //   eviction is still eventually detected from power-delta — so parking the EVENT record loses no safety.
        this.log.warn(`ingest.reconcile hold-exhausted correlationId=${record.correlationId} attempts=${attempts}`);
        await this.terminal(source.orgId, record._id, dedupeKey, 'rejected', 'retry-exhausted', record);
        return;
      }
      this.log.warn(`ingest.reconcile hold correlationId=${record.correlationId} attempts=${attempts}`);
      // FENCED like the terminal write, and for the same reason. This path also computes from a snapshot
      // (`record.attempts + 1`), so a worker that has lost the record would otherwise write a LOWER count
      // than its successor already recorded — moving the retry budget backwards and, at the bound, buying a
      // poison record extra lives.
      await this.records.setState(source.orgId, record._id, { attempts }, { leaseOwner: record.leaseOwner });
      return; // dedupe stays 'pending' so a redelivery / drain re-enqueues (until the cap)
    }

    if (decision.outcome === 'reject') {
      if (record.stopCapturePending && this.stopCapture && live && stopHistory &&
        !await this.stopCapture.ownershipLost(ctx, source, account, record, live, stopHistory, new Date(), this.namePrefix)) return;
      await this.terminal(source.orgId, record._id, dedupeKey, 'rejected', decision.reason, record);
      return;
    }

    // Capture authorized historical facts even when today's running VM supersedes the legacy down marker.
    // A refused/lost record fence cannot proceed to the old lifecycle consequences.
    if (record.stopCapturePending && this.stopCapture && live &&
      !await this.stopCapture.capture(ctx, source, account, record, live, this.namePrefix)) return;

    // the cloud-agnostic box id (= ev.vmAzureId for Azure; the instance ARN for AWS) — the id stamped on every write
    const boxId = boxResourceIdOf(ev);

    if (decision.outcome === 'supersede') {
      // The audit row is a CONSEQUENCE of the supersession, so it goes inside the claim like every other one
      // (L04). Written first, a refused claim left a row saying this event was superseded by a worker whose
      // decision was never recorded — the opposite of what actually happened.
      await this.terminal(source.orgId, record._id, dedupeKey, 'superseded', 'api-contradicts', record, kind, false, async () => {
        // Carries the provider event id so a REPLAY of this same supersession writes one row, not two — the
        // audit repo derives a deterministic id from it (L02). Without it this row alone stayed duplicable.
        await this.auditRepo.append(ctx, { actorUserId: 'system:event-ingest', action: 'event-superseded', vmAzureId: boxId, detail: kind, providerEventId: ev.providerEventId });
      });
      return;
    }

    /**
     * The ownership re-check that used to stand here is GONE, and its removal is the point rather than a tidy-up.
     * It read the lease and then did the work, which narrows a window without closing it — a check is not a
     * claim, and the lease could still lapse on the next line. The claim below does the job the check was
     * standing in for: nothing is written unless this worker's decision was accepted.
     */
    /**
     * The fallback is the record's OWN arrival time, not the clock (L04, r2). An event without an `eventTime`
     * used to be stamped `now`, so a replay — which is exactly what a resumed decision is — wrote a DIFFERENT
     * instant each pass, contradicting the stable-eviction-stamp rule this line exists to honour. `receivedAt`
     * is durable and identical on every replay, and it is the closest instant we actually observed.
     */
    const occurredAt = ev.eventTime ? new Date(ev.eventTime) : (record.receivedAt ?? new Date());
    await this.terminal(source.orgId, record._id, dedupeKey, 'applied', null, record, kind, true, async () => {
      if (this.stopCapture && kind === 'evicted') return;
      if (this.stopCapture && kind === 'started') {
        await this.auditRepo.append(ctx, this.factAudit('started', ev, occurredAt)); return;
      }
      // ── APPLY the confirmed fact through the org's PUBLISHED repo seams (never a raw handle, §2.2) ──
      if (kind === 'evicted') {
        await this.vmsRepo.setEvicted(ctx, boxId, occurredAt, occurredAt); // R2-M6 — stamp occurredAt, not now; and ORDER by it
        await this.auditRepo.append(ctx, this.factAudit('evicted', ev, occurredAt));
      } else if (kind === 'started' && (live?.priority ?? '').toLowerCase() === 'spot') {
        await this.vmsRepo.setEvicted(ctx, boxId, null, occurredAt); // recovery clears the marker — ordered by the event's own instant
        await this.auditRepo.append(ctx, this.factAudit('recovered', ev, occurredAt));
      } else {
        // An ON-DEMAND box's start lands here, under its own kind (`started`): it was never evicted, so it has no
        // eviction marker to clear, and calling it `recovered` would put it in the eviction history (2026-09-19).
        // the DISTINCT non-eviction lifecycle kinds — audited under their own action, never relabeled (DOMAIN §4)
        await this.auditRepo.append(ctx, this.factAudit(kind, ev, occurredAt));
      }
    });
  }

  /**
   * Drain an AWS EventBridge record (M5.3). The real `AwsEventAdapter` already NORMALIZED the delivery; here we
   * CLASSIFY it with the AWS classifier (`classifyAwsLifecycle`, reusing the SAME `LifecycleKind` taxonomy so the spot
   * kinds can never diverge — `evicted` still requires POSITIVE interruption evidence), then HOLD.
   *
   * Why HOLD and not apply: applying a lifecycle FACT requires the reconcile-against-API confirmer (an AWS
   * `DescribeInstances` read under the bound role's creds + the EC2-tag `spotOrg` nonce gate). That live AWS read is
   * GATE-D (zero live AWS in this workspace; the AWS power-control seam is standalone, not injected into mt-events).
   * The fail-closed rule (codex B3) forbids writing a fact unconfirmed, so the record stays `pending` (attempts-bounded
   * like the Azure ARM-unreachable hold) and nothing is written to `vms`/`audit`. The classified kind is recorded on
   * the durable record (diagnosability) without being alarmed. When the live AWS confirmer lands (GATE-D), the SAME
   * drain applies it. This is the mocked-seam contract: normalize + classify now, confirm + apply at GATE-D.
   */
  private async drainAwsRecord(ev: NormalizedProviderEvent, record: EventRecordDoc, dedupeKey: string, orgId: string): Promise<void> {
    // ec2State is parsed from the normalized `operation` ('ec2:state/<state>' | 'ec2:spot-interruption' | …); the live
    // power state / instance-lifecycle are UNKNOWN without the GATE-D DescribeInstances read, so the classifier sees
    // them empty → `evicted` (which requires a live deallocated+spot read) can never fire pre-confirmation (correct:
    // we don't alarm an eviction we haven't confirmed). It DOES resolve `started`/`unknown-platform-deallocate`/etc.
    const ec2State = ev.operation.startsWith('ec2:state/') ? ev.operation.slice('ec2:state/'.length) : '';
    const awsNorm: NormalizedAwsLifecycle = {
      ec2State,
      interruptionReason: ev.resourceHealthReason,
      callerKind: awsCallerKind(ev.callerAppId),
      instanceLifecycle: '', // unknown until the GATE-D DescribeInstances read
      livePowerState: normalizeEc2PowerState(ec2State), // best-effort from the event state; the live read confirms at GATE-D
    };
    const kind = classifyAwsLifecycle(awsNorm);

    // HOLD — never apply a fact unconfirmed (codex B3). Unlike the Azure ARM-unreachable hold, an AWS record is NOT
    // parked TERMINAL at a retry cap: the Azure park is safe ONLY because the Azure reconcile worker's power-delta
    // backstop (`mt-reconcile.trackEviction`) still catches a real eviction independently (design §6.5). There is NO
    // such AWS backstop today — the AWS reconcile-against-API confirmer is GATE-D and unwired (the reconcile worker is
    // Azure-only). So parking an AWS record `rejected:retry-exhausted` would set the global dedupe terminal and make a
    // genuine provider redelivery a dropped duplicate, silently losing a real signal with no safety net (codex round-3
    // major). Therefore the AWS record stays `pending` indefinitely; the ONLY thing that drains it terminal is the
    // live GATE-D confirmer when it lands. `attempts` is still incremented + the classified kind recorded for
    // diagnosability (a stuck-pending AWS row past N hours is the per-source "GATE-D not wired / down" signal, §7),
    // never an unbounded silent leak — it is an EXPECTED, findable hold, not a forgotten one.
    const attempts = record.attempts + 1;
    this.log.warn(`ingest.reconcile aws-hold-gate-d correlationId=${record.correlationId} kind=${kind} attempts=${attempts}`);
    // `awaitingCapability` is what makes the paragraph above TRUE rather than merely intended (L01). Without it
    // the drain worker's generic `attempts >= MAX` park contradicted it on the ninth pass, writing
    // `rejected: retry-exhausted` — a false statement about a record that never failed, and a silent loss,
    // because the terminal dedupe row then turns the provider's next redelivery into a dropped duplicate.
    await this.records.setState(orgId, record._id, { attempts, kind, awaitingCapability: 'aws-confirmer-gate-d' },
      { leaseOwner: record.leaseOwner }); // same fence: a lost owner must not lower the count either
  }

  /**
   * Build a lifecycle fact-audit row. The fields are now first-class on `AuditDoc` (design §2.2 / codex M13), so no
   * cast is needed. The (vmAzureId, action, providerEventId) triple is the row's idempotency KEY; the partial unique
   * INDEX that hard-enforces "a redelivered event never doubles the row" is a GATE-C/migration concern not yet wired
   * (design §6.5 item 2) — at THIS layer the FSM's terminal-dedupe (a duplicate of an applied record is a no-op,
   * §6.1) is what prevents a second write, with the index as the belt-and-suspenders to be added at GATE-C.
   * `vmAzureId` here is the cloud-agnostic box id (v1 column name; the AWS instance ARN for an AWS source).
   */
  private factAudit(action: string, ev: NormalizedProviderEvent, occurredAt: Date): Omit<AuditDoc, '_id' | 'orgId' | 'createdAt'> {
    return {
      actorUserId: 'system:event-ingest',
      action,
      vmAzureId: boxResourceIdOf(ev),
      providerEventId: ev.providerEventId,
      occurredAt,
      confirmedByApi: true,
    };
  }

  /**
   * Write the terminal decision, FENCED by the ownership this path took the record under (L04, 2026-09-10).
   *
   * The fence is `record.leaseOwner` — the value the record carried when this path received it. A worker that
   * claimed it holds its own id; the inline ingest path holds `null`. Either way, if someone else has taken the
   * record since, this write matches nothing and the decision is stale.
   *
   * When it is stale the DEDUPE OUTCOME is not written either, and that pairing is the point: the dedupe row is
   * what a redelivery is answered from, so writing it for a decision the record itself refused would publish an
   * outcome that never happened.
   */
  /**
   * Finish a record whose decision was already committed: re-apply its consequences, then close it.
   *
   * Deliberately narrow. It re-runs the SAME consequences the original decision implied and re-reads nothing that
   * could change the answer — the whole point is that the answer is no longer open.
   */
  private async completeDecidedRecord(
    ctx: OrgContext, source: EventSourceDoc, ev: NormalizedProviderEvent, record: EventRecordDoc, dedupeKey: string,
  ): Promise<void> {
    const decided = record.decidedState as 'applied' | 'superseded' | 'rejected';
    const kind = record.kind ?? '';
    const boxId = boxResourceIdOf(ev);
    /**
     * The fallback is the record's OWN arrival time, not the clock (L04, r2). An event without an `eventTime`
     * used to be stamped `now`, so a replay — which is exactly what a resumed decision is — wrote a DIFFERENT
     * instant each pass, contradicting the stable-eviction-stamp rule this line exists to honour. `receivedAt`
     * is durable and identical on every replay, and it is the closest instant we actually observed.
     */
    const occurredAt = ev.eventTime ? new Date(ev.eventTime) : (record.receivedAt ?? new Date());
    this.log.warn(`ingest.resume correlationId=${record.correlationId} decided=${decided} — re-applying the consequences of a decision already taken`);

    if (decided === 'applied') {
      if (this.stopCapture && source.provider === 'azure' && ['evicted', 'started'].includes(kind)) {
        // Durable capture already committed before this decision. The single effect owner owns markers/recovery.
        if (!record.stopCapture) throw new Error('Legacy decided Azure work requires explicit migration');
        if (kind === 'started') await this.auditRepo.append(ctx, this.factAudit('started', ev, occurredAt));
      } else
      if (kind === 'evicted') {
        await this.vmsRepo.setEvicted(ctx, boxId, occurredAt, occurredAt);
        await this.auditRepo.append(ctx, this.factAudit('evicted', ev, occurredAt));
      } else if (kind === 'started') {
        await this.vmsRepo.setEvicted(ctx, boxId, null, occurredAt);
        await this.auditRepo.append(ctx, this.factAudit('recovered', ev, occurredAt));
      } else {
        await this.auditRepo.append(ctx, this.factAudit(kind, ev, occurredAt));
      }
    } else if (decided === 'superseded') {
      await this.auditRepo.append(ctx, { actorUserId: 'system:event-ingest', action: 'event-superseded', vmAzureId: boxId, detail: kind, providerEventId: ev.providerEventId });
    }
    // `rejected` has no consequence beyond the record itself, so there is nothing to re-apply.

    const closed = await this.records.setState(source.orgId, record._id, {
      state: decided, kind: record.kind, rejectReason: record.rejectReason ?? null, processedAt: new Date(),
      confirmedByApi: record.confirmedByApi, attempts: record.attempts + 1,
    }, { leaseOwner: record.leaseOwner });
    // Same rule as the close above: an outcome the dedupe layer would treat as final is published only when the
    // record actually reached it.
    if (!closed) {
      this.log.warn(`ingest.resume REFUSED correlationId=${record.correlationId} decided=${decided} — the record stays open for a later drain`);
      return;
    }
    await this.dedupe.setOutcome(dedupeKey, decided);
  }

  /**
   * L04 — THE DECISION IS CLAIMED FIRST, ITS CONSEQUENCES STAY RETRYABLE, AND NEITHER CAN BE LOST.
   *
   * Three arrangements were tried here and the first two each traded one failure for another, which is worth
   * recording because the trade is the whole subject.
   *
   * ORIGINALLY the consequences went first — the VM mirror stamped, an audit row appended — and the fenced write
   * came after. A worker whose write was refused because a newer one had already decided otherwise had, by then,
   * stamped an eviction and written an audit row for a fact the system decided not to apply. An ownership
   * re-check just before the effects narrowed that window without closing it: a check is not a claim.
   *
   * THEN the order was inverted, committing the record TERMINAL first and doing the work only on a win. That
   * closed the race and opened a worse hole, which the reviewer demonstrated rather than argued: an exception
   * between the two — no crash needed — left the record terminal with its consequences unapplied, and because a
   * redelivery of a terminal record is deduped and the drain skips terminal records, a lost audit row was lost
   * PERMANENTLY. The justification offered for that trade was also wrong on the facts: the mirror does not only
   * heal in one direction, since reconcile clears a stale eviction marker on a running box.
   *
   * SO THE CLAIM AND THE CLOSE ARE SEPARATE WRITES. The first fixes the DECISION under the ownership fence and
   * leaves the record NON-TERMINAL; nobody else may re-decide it, and nothing has been promised yet. The
   * consequences then run, idempotently. Only afterwards is the record closed and the dedupe outcome recorded.
   * A failure anywhere in between leaves a drainable record carrying a settled decision, so the next pass
   * re-applies the consequences and never re-opens the question.
   */
  private async terminal(
    orgId: string, recordId: string, dedupeKey: string,
    state: 'applied' | 'superseded' | 'rejected', reason: string | null,
    record: EventRecordDoc, kind?: string, confirmedByApi = false,
    /** The decision's consequences. Run ONLY after the claim wins, and re-run by a later drain if they fail. */
    onWon?: () => Promise<void>,
  ): Promise<boolean> {
    // CLAIM — fenced on ownership, and deliberately NOT terminal: the record must stay drainable until its
    // consequences have landed.
    const claimed = await this.records.setState(orgId, recordId, {
      state: 'processing', decidedState: state, decidedAt: new Date(),
      kind: kind ?? record.kind, rejectReason: reason,
      confirmedByApi, attempts: record.attempts + 1,
      ...(state === 'rejected' && record.stopCapturePending ? { stopCapturePending: false } : {}),
    }, { leaseOwner: record.leaseOwner, undecided: true });
    if (!claimed) {
      this.log.warn(`ingest.terminal SUPERSEDED correlationId=${record.correlationId} state=${state} — the record is no longer held by this owner; its decision was NOT written, NO side effect was applied, and the dedupe outcome was left alone`);
      return false;
    }
    /**
     * A failure here leaves the record `processing` with its decision recorded, which is exactly the state the
     * drain reclaims — so the consequences are retried, not lost. It is re-thrown rather than swallowed: the
     * caller's own error path and the attempt counter are what make the retry visible instead of silent.
     */
    if (onWon) await onWon();
    // CLOSE — the record becomes terminal only now, with its consequences already applied.
    const closed = await this.records.setState(orgId, recordId, {
      state, kind: kind ?? record.kind, rejectReason: reason, processedAt: new Date(),
      confirmedByApi, attempts: record.attempts + 1,
      ...(record.stopCapturePending ? { stopCapturePending: false } : {}),
    }, { leaseOwner: record.leaseOwner });
    /**
     * The dedupe outcome is published ONLY on a close that applied. Publishing it regardless was the same
     * "report the intention, not the result" mistake one level down: a refused close leaves the record open for
     * a later pass to finish, and telling the dedupe layer the event is settled would make every redelivery a
     * no-op while the work was still outstanding.
     */
    if (!closed) {
      this.log.warn(`ingest.close REFUSED correlationId=${record.correlationId} state=${state} — the record stays open with its decision recorded; a later drain will finish it`);
      return false;
    }
    await this.dedupe.setOutcome(dedupeKey, state);
    return true;
  }

  /** Resolve who deallocated the VM (the deallocate split). The tool's own SP → tool-stopped; a customer → external. */
  private resolveCallerKind(callerAppId: string | null | undefined, toolSpClientId: string | undefined): CallerKind {
    if (!callerAppId) return 'platform'; // a platform-driven event carries no caller app id
    if (toolSpClientId && callerAppId === toolSpClientId) return 'tool-sp';
    if (generationOfManagedValue(callerAppId) !== null) return 'tool-sp';
    return 'customer';
  }
}

/** Parse the resource group from an Azure resource id (hostile-safe — returns '' if not parseable, never throws). */
function resourceGroupOf(id: string): string {
  const m = /\/resourceGroups\/([^/]+)\//i.exec(id);
  return m ? m[1] : '';
}
/** Parse the VM name from an Azure resource id (hostile-safe). */
function vmNameOf(id: string): string {
  const m = /\/virtualMachines\/([^/]+)$/i.exec(id);
  return m ? m[1] : '';
}
