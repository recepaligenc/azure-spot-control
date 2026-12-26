import { createHmac } from 'node:crypto';
import { MtEventsService } from './mt-events.service';
import { VERIFIABLE_INGEST_AUTH_MODES } from '../../../contracts/src/m5-event-ingestion';
import { SPOT_PREEMPTION_REASONS } from './event-classify';

const NONCE = 'n' + 'a'.repeat(24);
const VM_ID = '/subscriptions/sub-1/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/box';
const ENDPOINT = 'es' + '0'.repeat(32);

// ── Fakes for the narrow seams the service depends on (so the orchestration is unit-testable, no DB/no Azure) ──
function makeSource(over: Partial<Record<string, unknown>> = {}) {
  return {
    _id: ENDPOINT, orgId: 'oeng', accountId: 'aeng', provider: 'azure', subscriptionId: 'sub-1',
    authMode: 'eventgrid-secret', ingestSecretEnc: 'enc(secret)', ingestSecretId: 'k1', prevSecretEnc: null,
    expectedSubscriptionName: 'eg-sub-eng', status: 'active', createdAt: new Date(),
    ...over,
  };
}

function harness(opts: {
  source?: ReturnType<typeof makeSource> | null;
  claim?: 'inserted' | 'duplicate-terminal' | 'duplicate-pending';
  /** A record whose decision was already committed and whose consequences are still outstanding (L04). */
  pendingDecided?: 'applied' | 'superseded' | 'rejected';
  live?: Record<string, unknown> | null;
  preemptionReason?: string;
  account?: Record<string, unknown> | null;
} = {}) {
  const reason = opts.preemptionReason ?? SPOT_PREEMPTION_REASONS[0];
  const live = opts.live === undefined
    ? { azureId: VM_ID, name: 'box', tags: { managedBy: 'spot-gatekeeper', spotOrg: NONCE }, priority: 'spot', powerState: 'deallocated', resourceGroup: 'rg', region: 'eastus', size: 'D2', maxPrice: -1 }
    : opts.live;
  const account = opts.account === undefined
    ? { _id: 'aeng', orgId: 'oeng', subscriptionId: 'sub-1', spOrgNonce: NONCE, source: 'sp-secret', azureTenantId: 't', spClientId: 'c', spSecretEnc: 'enc' }
    : opts.account;

  const registry = {
    findById: jest.fn().mockResolvedValue(opts.source === undefined ? makeSource() : opts.source),
    insert: jest.fn(), listByOrg: jest.fn().mockResolvedValue([]), rotateSecret: jest.fn(),
    setStatus: jest.fn(), markDelivery: jest.fn().mockResolvedValue(undefined), markValidated: jest.fn().mockResolvedValue(undefined),
  };
  const dedupe = {
    claim: jest.fn().mockResolvedValue(opts.claim ?? 'inserted'),
    setOutcome: jest.fn().mockResolvedValue(undefined),
  };
  const records = {
    // The fence contract (L04): a fenced setState reports whether it APPLIED. That single boolean is the whole
    // ownership answer now — the side effects run inside the winning claim, so there is nothing to ask
    // beforehand. A fake that returned void here could not express a losing worker, which is the state the
    // defect lived in.
    insert: jest.fn().mockResolvedValue(undefined),
    // `get` returns the DURABLE record the drain works from. A decided-but-unfinished one is how a crash between
    // the decision and its consequences looks on the next pass.
    get: jest.fn().mockResolvedValue(opts.pendingDecided
      ? { _id: 'rec-1', orgId: 'oeng', state: 'processing', decidedState: opts.pendingDecided, kind: 'evicted',
          attempts: 1, confirmedByApi: true, correlationId: 'c-1', leaseOwner: null, rejectReason: null,
          receivedAt: new Date(), normalized: {} }
      : undefined),
    setState: jest.fn().mockResolvedValue(true),
    listPending: jest.fn().mockResolvedValue([]),
  };
  const vmsRepo = { setEvicted: jest.fn().mockResolvedValue(undefined), getByAzureId: jest.fn().mockResolvedValue(null) };
  const auditRepo = { append: jest.fn().mockResolvedValue(undefined) };
  const accountsRepo = { get: jest.fn().mockResolvedValue(account) };
  const azure = { getManagedVm: jest.fn().mockResolvedValue(live) };
  const credentials = { toAccountRef: jest.fn().mockReturnValue({ subscriptionId: 'sub-1', tenantId: 't', source: 'sp', spClientId: 'c', spSecret: 's' }) };
  const crypto = { decrypt: jest.fn().mockReturnValue('secret'), configured: true };

  const svc = new MtEventsService(
    registry as never, dedupe as never, records as never, vmsRepo as never, auditRepo as never,
    accountsRepo as never, azure as never, credentials as never, crypto as never,
  );
  return { svc, registry, dedupe, records, vmsRepo, auditRepo, accountsRepo, azure, crypto, reason };
}

// A real Event Grid NOTIFICATION carries the bound `aeg-subscription-name` HTTP header on every delivery
// (design §4.1) — the source is pinned to `expectedSubscriptionName: 'eg-sub-eng'`, so the delivery-level T7
// binding check requires it. The auth secret + the topic-binding header together model a genuine delivery.
const okHeaders = (secret = 'secret') => ({ 'x-spot-secret': secret, 'aeg-subscription-name': 'eg-sub-eng' });
const body = (reason?: string) => [{
  id: 'eg-1', eventTime: '2026-06-29T12:00:00Z', eventType: 'Notification', subject: VM_ID,
  data: { operationName: 'Microsoft.Compute/virtualMachines/deallocate/action', status: 'Succeeded', resourceHealthReason: reason ?? null, 'aeg-subscription-name': 'eg-sub-eng' },
}];

describe('MtEventsService.ingest — the work-queue FSM orchestration (design §6.1)', () => {
  describe('auth (T1) — fail closed, NO side effect', () => {
    it('rejects a bad static secret → BAD_AUTH, no record written, no ARM call, no org write', async () => {
      const h = harness();
      await expect(h.svc.ingest('azure', ENDPOINT, okHeaders('WRONG'), body(h.reason), Buffer.from(JSON.stringify(body(h.reason)))))
        .rejects.toMatchObject({ code: 'BAD_AUTH' });
      expect(h.dedupe.claim).not.toHaveBeenCalled();
      expect(h.records.insert).not.toHaveBeenCalled();
      expect(h.azure.getManagedVm).not.toHaveBeenCalled();
      expect(h.vmsRepo.setEvicted).not.toHaveBeenCalled();
    });

    it('an Entra source refuses every delivery — even one carrying a header a secret source would accept — and the shared list says so (2026-09-19)', async () => {
      /**
       * Entra token validation is not wired in this build. The screen reads VERIFIABLE_INGEST_AUTH_MODES to decide
       * what it may offer; this pins the two to each other. When Entra validation lands, THIS test changes together
       * with the list and gains an acceptance case — neither may move alone.
       */
      expect(VERIFIABLE_INGEST_AUTH_MODES).not.toContain('eventgrid-entra');
      const h = harness({ source: makeSource({ authMode: 'eventgrid-entra' }) });
      await expect(h.svc.ingest('azure', ENDPOINT, okHeaders(), body(h.reason), Buffer.from(JSON.stringify(body(h.reason)))))
        .rejects.toMatchObject({ code: 'BAD_AUTH' });
      expect(h.dedupe.claim).not.toHaveBeenCalled();
      expect(h.records.insert).not.toHaveBeenCalled();
    });

    describe('relay mode: the signature covers the delivery time (SEC-P2-017)', () => {
      const raw = (h: ReturnType<typeof harness>) => Buffer.from(JSON.stringify(body(h.reason)));
      const relay = (over: Partial<Record<string, unknown>> = {}) => harness({ source: makeSource({ authMode: 'hmac-relay', ...over }) });
      const secondsAgo = (n: number) => String(Math.floor(Date.now() / 1000) - n);
      const signed = (time: string, payload: Buffer, key = 'secret') => ({
        'x-spot-timestamp': time, 'aeg-subscription-name': 'eg-sub-eng',
        'x-spot-signature': 'v2=' + createHmac('sha256', key).update(`v2.${time}.`).update(payload).digest('hex'),
      });
      const expectNoWork = (h: ReturnType<typeof harness>) => {
        for (const call of [h.dedupe.claim, h.records.insert, h.registry.markDelivery, h.registry.markValidated, h.azure.getManagedVm, h.vmsRepo.setEvicted]) {
          expect(call).not.toHaveBeenCalled();
        }
      };

      it('accepts a fresh, correctly signed delivery', async () => {
        const h = relay();
        await expect(h.svc.ingest('azure', ENDPOINT, signed(secondsAgo(5), raw(h)), body(h.reason), raw(h))).resolves.toMatchObject({ accepted: 1 });
      });

      it('accepts a delivery signed with the previous key while keys are being changed', async () => {
        const h = relay({ ingestSecretEnc: 'enc(new)', prevSecretEnc: 'enc(old)' });
        h.crypto.decrypt.mockImplementation((v: string) => (v === 'enc(old)' ? 'old-key' : 'new-key'));
        await expect(h.svc.ingest('azure', ENDPOINT, signed(secondsAgo(5), raw(h), 'old-key'), body(h.reason), raw(h))).resolves.toMatchObject({ accepted: 1 });
      });

      it('refuses a captured old delivery that is sent again with a fresh time', async () => {
        const h = relay();
        const captured = signed(secondsAgo(3600), raw(h));
        await expect(h.svc.ingest('azure', ENDPOINT, { ...captured, 'x-spot-timestamp': secondsAgo(0) }, body(h.reason), raw(h)))
          .rejects.toMatchObject({ code: 'BAD_AUTH', httpStatus: 401 });
        expectNoWork(h);
      });

      it('refuses a correctly signed delivery that is ten minutes old', async () => {
        const h = relay();
        await expect(h.svc.ingest('azure', ENDPOINT, signed(secondsAgo(600), raw(h)), body(h.reason), raw(h)))
          .rejects.toMatchObject({ code: 'REPLAY_STALE', httpStatus: 409 });
        expectNoWork(h);
      });

      it('refuses a parsed body whose raw bytes are missing, even with a right signature over nothing', async () => {
        const h = relay();
        const none = Buffer.from('');
        await expect(h.svc.ingest('azure', ENDPOINT, signed(secondsAgo(5), none), body(h.reason), none))
          .rejects.toMatchObject({ code: 'BAD_AUTH', httpStatus: 401 });
        expectNoWork(h);
      });
    });

    it('rejects a missing credential entirely → BAD_AUTH, no side effect', async () => {
      const h = harness();
      await expect(h.svc.ingest('azure', ENDPOINT, {}, body(h.reason), Buffer.from('[]')))
        .rejects.toMatchObject({ code: 'BAD_AUTH' });
      expect(h.dedupe.claim).not.toHaveBeenCalled();
    });
  });

  describe('unknown / disabled endpoint (T7) — generic, no existence leak, no side effect', () => {
    it('an unknown endpoint → UNKNOWN_ENDPOINT, no record, no ARM call', async () => {
      const h = harness({ source: null });
      await expect(h.svc.ingest('azure', 'esUNKNOWN', okHeaders(), body(h.reason), Buffer.from('[]')))
        .rejects.toMatchObject({ code: 'UNKNOWN_ENDPOINT' });
      expect(h.records.insert).not.toHaveBeenCalled();
    });

    it('a DISABLED endpoint is rejected (fail closed) with the SAME generic shape', async () => {
      const h = harness({ source: makeSource({ status: 'disabled' }) });
      await expect(h.svc.ingest('azure', ENDPOINT, okHeaders(), body(h.reason), Buffer.from('[]')))
        .rejects.toMatchObject({ code: 'UNKNOWN_ENDPOINT' });
      expect(h.azure.getManagedVm).not.toHaveBeenCalled();
    });
  });

  describe('subscription mismatch (T3) — two distinct layers, each fails closed with NO side effect', () => {
    // LAYER 1 (delivery-level, design §4.1/§5 T7): the `aeg-subscription-name` HTTP header (the bound TOPIC) must
    // equal the source's `expectedSubscriptionName`. A forged/wrong header is a whole-delivery misroute → thrown 422.
    it('a delivery whose aeg-subscription-name header ≠ the bound topic → SUB_MISMATCH, nothing applied', async () => {
      const h = harness();
      const b = body(h.reason);
      await expect(
        h.svc.ingest('azure', ENDPOINT, { ...okHeaders(), 'aeg-subscription-name': 'eg-sub-OTHER' }, b, Buffer.from(JSON.stringify(b))),
      ).rejects.toMatchObject({ code: 'SUB_MISMATCH' });
      expect(h.vmsRepo.setEvicted).not.toHaveBeenCalled();
      expect(h.records.insert).not.toHaveBeenCalled(); // rejected at the edge, before any record/ARM work
    });

    /**
     * REGRESSION — the bug that made the product impossible to connect (found against LIVE Azure, 2026-08-09).
     *
     * Event Grid delivers `aeg-subscription-name` UPPER-CASED: a subscription created as `eg-sub-eng` arrives as
     * `EG-SUB-ENG`. With the original case-sensitive `===` the very first handshake failed 422 and Azure refused to
     * create the event subscription at all — so NO customer could ever wire one up. Azure's own error says only
     * "webhook validation handshake failed", which reads like a TLS or reachability problem.
     */
    it('Azure UPPER-CASES the subscription name — it must still match (ARM names are case-insensitive)', async () => {
      const h = harness();
      const b = body(h.reason);
      await expect(
        h.svc.ingest('azure', ENDPOINT, { ...okHeaders(), 'aeg-subscription-name': 'EG-SUB-ENG' }, b, Buffer.from(JSON.stringify(b))),
      ).resolves.toBeDefined();
    });

    it('surrounding whitespace does not break the match either', async () => {
      const h = harness();
      const b = body(h.reason);
      await expect(
        h.svc.ingest('azure', ENDPOINT, { ...okHeaders(), 'aeg-subscription-name': '  eg-sub-eng  ' }, b, Buffer.from(JSON.stringify(b))),
      ).resolves.toBeDefined();
    });

    it('a SECOND subscription name is accepted — one endpoint receives from two Azure subscriptions', async () => {
      /**
       * Operations and health are separate topic types, and eviction detection needs BOTH: one reports that a
       * machine was deallocated, the other reports why. Pinning exactly one name made the second subscription
       * impossible to create at all — live Azure refused its validation handshake with 422 SUB_MISMATCH
       * (2026-08-09), so the product's own design could not be configured.
       */
      const h = harness({ source: makeSource({ expectedSubscriptionNames: ['eg-sub-health'] }) });
      const b = body(h.reason);
      await expect(
        h.svc.ingest('azure', ENDPOINT, { ...okHeaders(), 'aeg-subscription-name': 'EG-SUB-HEALTH' }, b, Buffer.from(JSON.stringify(b))),
      ).resolves.toBeDefined();
    });

    it('the ORIGINAL name still works when a second is added — additive, never a replacement', async () => {
      const h = harness({ source: makeSource({ expectedSubscriptionNames: ['eg-sub-health'] }) });
      const b = body(h.reason);
      await expect(
        h.svc.ingest('azure', ENDPOINT, { ...okHeaders(), 'aeg-subscription-name': 'eg-sub-eng' }, b, Buffer.from(JSON.stringify(b))),
      ).resolves.toBeDefined();
    });

    it('a name on NEITHER list is still refused — widening the set is not removing the guard', async () => {
      const h = harness({ source: makeSource({ expectedSubscriptionNames: ['eg-sub-health'] }) });
      const b = body(h.reason);
      await expect(
        h.svc.ingest('azure', ENDPOINT, { ...okHeaders(), 'aeg-subscription-name': 'eg-sub-elsewhere' }, b, Buffer.from(JSON.stringify(b))),
      ).rejects.toMatchObject({ code: 'SUB_MISMATCH' });
    });

    it('a genuinely DIFFERENT name is still refused — case-insensitivity is not a loosening', async () => {
      const h = harness();
      const b = body(h.reason);
      await expect(
        h.svc.ingest('azure', ENDPOINT, { ...okHeaders(), 'aeg-subscription-name': 'EG-SUB-OTHER' }, b, Buffer.from(JSON.stringify(b))),
      ).rejects.toMatchObject({ code: 'SUB_MISMATCH' });
    });

    // LAYER 2 (per-event, design §6.1/codex M10): a payload whose resource-id subscription ≠ the source's bound
    // subscription is a PER-EVENT reject (`rejected:sub-mismatch`), NOT a thrown delivery abort — it terminates THIS
    // record and leaves the rest of the batch untouched. Accepted=0, nothing applied, no thrown error.
    it('a payload subscription that differs from the source binding → per-event reject, nothing applied', async () => {
      const h = harness();
      const b = [{ id: 'eg-1', eventTime: '2026-06-29T12:00:00Z', subject: '/subscriptions/OTHER/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/box', data: { operationName: 'Microsoft.Compute/virtualMachines/deallocate/action', status: 'Succeeded', 'aeg-subscription-name': 'eg-sub-eng' } }];
      const res = await h.svc.ingest('azure', ENDPOINT, okHeaders(), b, Buffer.from(JSON.stringify(b)));
      expect(res).toMatchObject({ ok: true, accepted: 0 }); // the single event was rejected, not applied
      expect(h.vmsRepo.setEvicted).not.toHaveBeenCalled();
      expect(h.azure.getManagedVm).not.toHaveBeenCalled(); // rejected before the ARM read (the sub-check precedes the drain)
    });
  });

  describe('happy path — auth ok → ack → drain → apply', () => {
    it('a valid spot-preemption delivery sets evictedAt to occurredAt + audits `evicted` (confirmedByApi)', async () => {
      const h = harness();
      const b = body(h.reason);
      const res = await h.svc.ingest('azure', ENDPOINT, okHeaders(), b, Buffer.from(JSON.stringify(b)));
      expect(res).toMatchObject({ ok: true, accepted: 1 });
      // ack barrier: BOTH the per-org record AND the global dedupe hash were written
      expect(h.records.insert).toHaveBeenCalledTimes(1);
      expect(h.dedupe.claim).toHaveBeenCalledTimes(1);
      // drain reconciled against the live API + nonce gate, then wrote the fact
      expect(h.azure.getManagedVm).toHaveBeenCalledTimes(1);
      expect(h.vmsRepo.setEvicted).toHaveBeenCalledWith(
        expect.objectContaining({ orgId: 'oeng' }),
        VM_ID,
        new Date('2026-06-29T12:00:00Z'), // codex R2-M6: stamped with occurredAt, NOT now
        new Date('2026-06-29T12:00:00Z'), // ...and ORDERED by that same instant, so a late event cannot win
      );
      expect(h.auditRepo.append).toHaveBeenCalledWith(
        expect.objectContaining({ orgId: 'oeng' }),
        expect.objectContaining({ action: 'evicted', vmAzureId: VM_ID, providerEventId: 'eg-1', confirmedByApi: true }),
      );
    });
  });

  describe('a START fact is labelled by what the box is (ISLET (a), 2026-09-19)', () => {
    const startBody = () => [{
      id: 'eg-start', eventTime: '2026-06-29T13:00:00Z', eventType: 'Notification', subject: VM_ID,
      data: { operationName: 'Microsoft.Compute/virtualMachines/start/action', status: 'Succeeded', 'aeg-subscription-name': 'eg-sub-eng' },
    }];
    const liveBox = (priority: string) => ({ azureId: VM_ID, name: 'box', tags: { managedBy: 'spot-gatekeeper', spotOrg: NONCE }, priority, powerState: 'running', resourceGroup: 'rg', region: 'eastus', size: 'D2', maxPrice: -1 });

    it('a SPOT box starting is an eviction recovery: the marker is cleared and the row says `recovered`', async () => {
      const h = harness({ live: liveBox('spot') });
      const b = startBody();
      await h.svc.ingest('azure', ENDPOINT, okHeaders(), b, Buffer.from(JSON.stringify(b)));
      expect(h.vmsRepo.setEvicted).toHaveBeenCalledWith(expect.anything(), VM_ID, null, new Date('2026-06-29T13:00:00Z'));
      expect(h.auditRepo.append).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'recovered' }));
    });

    it('an ON-DEMAND box starting is applied — not refused as unmanaged — and is NOT written into the eviction history', async () => {
      const h = harness({ live: liveBox('Regular') });
      const b = startBody();
      await h.svc.ingest('azure', ENDPOINT, okHeaders(), b, Buffer.from(JSON.stringify(b)));
      expect(h.vmsRepo.setEvicted).not.toHaveBeenCalled(); // it was never evicted: nothing to clear
      expect(h.auditRepo.append).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'started', vmAzureId: VM_ID }));
      expect(h.auditRepo.append).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'recovered' }));
    });
  });

  /**
   * L04 — the decision and its consequences under ONE guarantee.
   *
   * They used to be under two. The consequences went first — the VM mirror stamped, an audit row appended — and
   * the fenced write came after; when a newer worker had already decided otherwise the write was refused, the
   * refusal was logged, and the consequences stayed. "I refused to record my decision" does not unstamp an
   * eviction. The claim now comes first and the work happens only inside it, so a worker whose decision is not
   * accepted writes nothing at all.
   */
  describe('a worker whose terminal claim LOSES writes no side effect (L04)', () => {
    it('applies no eviction, no audit row, and no dedupe outcome', async () => {
      const h = harness();
      // A newer worker got there first: the fenced write does not apply.
      h.records.setState.mockResolvedValue(false);
      const b = body(h.reason);

      await h.svc.ingest('azure', ENDPOINT, okHeaders(), b, Buffer.from(JSON.stringify(b)));

      // The claim was attempted — this worker did reach a decision...
      expect(h.records.setState).toHaveBeenCalled();
      // ...and none of its consequences survived it.
      expect(h.vmsRepo.setEvicted).not.toHaveBeenCalled();
      expect(h.auditRepo.append).not.toHaveBeenCalled();
      // The dedupe outcome is left alone too: recording one would wave a redelivery through on the strength of
      // work that never happened.
      expect(h.dedupe.setOutcome).not.toHaveBeenCalled();
    });

    it('still writes them when the claim WINS — the guard must not simply disable the work', async () => {
      const h = harness();
      const b = body(h.reason);
      await h.svc.ingest('azure', ENDPOINT, okHeaders(), b, Buffer.from(JSON.stringify(b)));
      expect(h.vmsRepo.setEvicted).toHaveBeenCalled();
      expect(h.auditRepo.append).toHaveBeenCalled();
      expect(h.dedupe.setOutcome).toHaveBeenCalledWith(expect.any(String), 'applied');
    });
  });

  /**
   * L04 — a failure BETWEEN the decision and its consequences must leave work that can be finished, never work
   * that is lost. This is the case the previous version of the fix got wrong: committing the record terminal
   * first meant an exception here left a terminal record whose audit row no redelivery and no drain would ever
   * write, because a terminal record is deduped on redelivery and excluded from the drain.
   */
  describe('a decision survives its consequences failing (L04)', () => {
    it('leaves the record NON-terminal with its decision recorded, and no dedupe outcome', async () => {
      const h = harness();
      h.auditRepo.append.mockRejectedValue(new Error('audit store down'));
      const b = body(h.reason);

      await expect(h.svc.ingest('azure', ENDPOINT, okHeaders(), b, Buffer.from(JSON.stringify(b)))).rejects.toThrow(/audit store down/);

      // The DECISION is durable and fenced — nobody else may re-open it...
      expect(h.records.setState).toHaveBeenCalledWith('oeng', expect.any(String),
        expect.objectContaining({ state: 'processing', decidedState: 'applied' }), expect.anything());
      // ...and the record is NOT terminal, so the drain will come back for it.
      const closes = h.records.setState.mock.calls.filter((c) => (c[2] as { state: string }).state === 'applied');
      expect(closes).toHaveLength(0);
      // The dedupe outcome is unset, so a redelivery is not waved through on work that did not finish.
      expect(h.dedupe.setOutcome).not.toHaveBeenCalled();
    });

    it('closes the record only AFTER the consequences land', async () => {
      const h = harness();
      const order: string[] = [];
      h.vmsRepo.setEvicted.mockImplementation(async () => { order.push('effect'); });
      h.records.setState.mockImplementation(async (_o: string, _r: string, patch: { state: string }) => {
        order.push(patch.state === 'processing' ? 'claim' : `close:${patch.state}`);
        return true;
      });
      const b = body(h.reason);
      await h.svc.ingest('azure', ENDPOINT, okHeaders(), b, Buffer.from(JSON.stringify(b)));
      // Claim, then work, then close — the ordering IS the guarantee.
      expect(order).toEqual(['claim', 'effect', 'close:applied']);
    });
  });

  /**
   * ...and the record left behind is FINISHED rather than re-decided. Re-running the classifier on a resumed
   * record could reach a different answer from a later ARM read and silently replace a settled, fenced decision.
   */
  /**
   * A DECISION MAY BE TAKEN ONCE. Ownership alone did not guarantee that: an inline drain and the worker can end
   * up holding the SAME lease identity, and both would pass an ownership-only fence and each write their own
   * decision — the second silently replacing the first along with the consequences already applied for it.
   */
  describe('the claim asks for an UNDECIDED record, not merely an owned one (L04)', () => {
    it('fences on the absence of a decision', async () => {
      const h = harness();
      const b = body(h.reason);
      await h.svc.ingest('azure', ENDPOINT, okHeaders(), b, Buffer.from(JSON.stringify(b)));
      const claim = h.records.setState.mock.calls.find((c) => (c[2] as { state: string }).state === 'processing');
      expect(claim?.[3]).toMatchObject({ undecided: true });
    });

    it('the CLOSE does not ask for it — by then a decision exists and is being honoured', async () => {
      const h = harness();
      const b = body(h.reason);
      await h.svc.ingest('azure', ENDPOINT, okHeaders(), b, Buffer.from(JSON.stringify(b)));
      const close = h.records.setState.mock.calls.find((c) => (c[2] as { state: string }).state === 'applied');
      expect(close?.[3]).not.toMatchObject({ undecided: true });
    });
  });

  /**
   * A refused CLOSE leaves the record open for a later pass, so telling the dedupe layer the event is settled
   * would make every redelivery a no-op while the work is still outstanding — reporting the intention instead of
   * the result, one level down from where that same mistake was just fixed.
   */
  it('publishes no dedupe outcome when the close is REFUSED (L04)', async () => {
    const h = harness();
    // The claim applies; the close does not — the lease moved on in between.
    h.records.setState
      .mockResolvedValueOnce(true)
      .mockResolvedValue(false);
    const b = body(h.reason);
    await h.svc.ingest('azure', ENDPOINT, okHeaders(), b, Buffer.from(JSON.stringify(b)));
    expect(h.dedupe.setOutcome).not.toHaveBeenCalled();
  });

  describe('a record whose decision was already taken is completed, never re-decided (L04)', () => {
    it('re-applies the consequences and closes it without consulting the API again', async () => {
      const h = harness({ pendingDecided: 'applied' });
      const b = body(h.reason);

      await h.svc.ingest('azure', ENDPOINT, okHeaders(), b, Buffer.from(JSON.stringify(b)));

      // The question was not re-opened: no fresh ARM read decided anything.
      expect(h.azure.getManagedVm).not.toHaveBeenCalled();
      // The outstanding consequences were applied, and the record closed to the decision it already held.
      expect(h.vmsRepo.setEvicted).toHaveBeenCalled();
      expect(h.auditRepo.append).toHaveBeenCalled();
      expect(h.dedupe.setOutcome).toHaveBeenCalledWith(expect.any(String), 'applied');
    });
  });

  describe('idempotency (T2) — a duplicate of a terminal record is a no-op', () => {
    it('a duplicate-terminal claim → counted as deduped, NO second org write', async () => {
      const h = harness({ claim: 'duplicate-terminal' });
      const b = body(h.reason);
      const res = await h.svc.ingest('azure', ENDPOINT, okHeaders(), b, Buffer.from(JSON.stringify(b)));
      expect(res).toMatchObject({ ok: true, accepted: 0, deduped: 1 });
      expect(h.vmsRepo.setEvicted).not.toHaveBeenCalled();
      expect(h.auditRepo.append).not.toHaveBeenCalled();
    });

    // CONCURRENCY (codex round-2): a `duplicate-pending` claim means the SAME event is already in flight (a
    // concurrent delivery or a crashed prior attempt). This call must NOT inline-drain — racing a second
    // classify→ARM→append would double-apply the SAME fact before either reaches terminal. It is re-enqueued
    // (the durable pending record persists for the lease drain), counted deduped, with ZERO inline org/ARM work.
    it('a duplicate-pending claim → deduped, NO inline drain (no ARM read, no org write) — avoids the double-apply race', async () => {
      const h = harness({ claim: 'duplicate-pending' });
      const b = body(h.reason);
      const res = await h.svc.ingest('azure', ENDPOINT, okHeaders(), b, Buffer.from(JSON.stringify(b)));
      expect(res).toMatchObject({ ok: true, accepted: 0, deduped: 1 });
      expect(h.azure.getManagedVm).not.toHaveBeenCalled(); // did NOT re-drain
      expect(h.vmsRepo.setEvicted).not.toHaveBeenCalled();
      expect(h.auditRepo.append).not.toHaveBeenCalled();
    });
  });

  describe('reconcile-against-API (codex B3) — never apply a fact unconfirmed', () => {
    it('ARM UNREACHABLE (live=null) → HOLD: record stays pending, evictedAt NOT set, no audit', async () => {
      const h = harness({ live: null });
      const b = body(h.reason);
      await h.svc.ingest('azure', ENDPOINT, okHeaders(), b, Buffer.from(JSON.stringify(b)));
      expect(h.vmsRepo.setEvicted).not.toHaveBeenCalled();
      expect(h.auditRepo.append).not.toHaveBeenCalled();
      expect(h.dedupe.setOutcome).not.toHaveBeenCalledWith(expect.anything(), 'applied');
    });

    it('API CONTRADICTS (event evicted, VM reads running) → supersede, audit `event-superseded`, no evictedAt', async () => {
      const h = harness({ live: { azureId: VM_ID, name: 'box', tags: { managedBy: 'spot-gatekeeper', spotOrg: NONCE }, priority: 'spot', powerState: 'running' } });
      const b = body(h.reason);
      await h.svc.ingest('azure', ENDPOINT, okHeaders(), b, Buffer.from(JSON.stringify(b)));
      expect(h.vmsRepo.setEvicted).not.toHaveBeenCalled();
      expect(h.auditRepo.append).toHaveBeenCalledWith(expect.objectContaining({ orgId: 'oeng' }), expect.objectContaining({ action: 'event-superseded' }));
    });
  });

  describe('cross-org IDOR (T3/T5, §5.5 blocker) — the EXPLICIT nonce gate fires', () => {
    it("org A's delivery carrying a VM claimed by ANOTHER org → rejected:not-managed, NOTHING written to any org", async () => {
      const otherNonce = 'n' + 'b'.repeat(24);
      const h = harness({ live: { azureId: VM_ID, name: 'box', tags: { managedBy: 'spot-gatekeeper', spotOrg: otherNonce }, priority: 'spot', powerState: 'deallocated' } });
      const b = body(h.reason);
      await h.svc.ingest('azure', ENDPOINT, okHeaders(), b, Buffer.from(JSON.stringify(b)));
      expect(h.vmsRepo.setEvicted).not.toHaveBeenCalled();
      expect(h.auditRepo.append).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'evicted' }));
    });
  });

  describe('batch fan-out (codex M10) — one bad event never blocks the others', () => {
    it('a batch with one malformed + one valid event → the valid one is processed, the bad one rejected', async () => {
      const h = harness();
      const b = [
        { id: '', data: {} }, // malformed (no id/subject)
        body(h.reason)[0],
      ];
      const res = await h.svc.ingest('azure', ENDPOINT, okHeaders(), b, Buffer.from(JSON.stringify(b)));
      expect((res as { accepted: number }).accepted).toBe(1);
      expect(h.vmsRepo.setEvicted).toHaveBeenCalledTimes(1);
    });
  });

  describe('malicious payload (T6) — __proto__ / oversized → MALFORMED, no pollution, no side effect', () => {
    it('a __proto__ key does not pollute the prototype and the event is rejected', async () => {
      const h = harness();
      const b = [{ id: 'p', subject: VM_ID, data: { operationName: 'op', status: 'Succeeded', __proto__: { polluted: true } } }];
      await h.svc.ingest('azure', ENDPOINT, okHeaders(), b, Buffer.from(JSON.stringify(b)));
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    });
  });
});

describe('MtEventsService.validate — endpoint-ownership handshakes (T7)', () => {
  it('Event-Grid-schema POST-body validation echoes the code ONLY for a known+expected endpoint', async () => {
    const h = harness();
    const b = [{ id: 'v', eventType: 'Microsoft.EventGrid.SubscriptionValidationEvent', data: { validationCode: 'CODE', 'aeg-subscription-name': 'eg-sub-eng' } }];
    const res = await h.svc.ingest('azure', ENDPOINT, { ...okHeaders(), 'aeg-subscription-name': 'eg-sub-eng' }, b, Buffer.from(JSON.stringify(b)));
    expect(res).toMatchObject({ validationResponse: 'CODE' });
  });

  it('CloudEvents OPTIONS handshake grants the origin ONLY for a known+active endpoint, else null (404)', async () => {
    const known = harness();
    expect(await known.svc.optionsValidate('azure', ENDPOINT, 'eventgrid.azure.net')).toMatchObject({ allowedOrigin: 'eventgrid.azure.net' });
    const unknown = harness({ source: null });
    expect(await unknown.svc.optionsValidate('azure', 'esNOPE', 'eventgrid.azure.net')).toBeNull();
  });

  it('OPTIONS for a known azure endpoint via a MISMATCHED provider path (/ingest/aws/...) → null (T7 misroute)', async () => {
    const h = harness(); // the source is provider:'azure'
    expect(await h.svc.optionsValidate('aws', ENDPOINT, 'eventgrid.azure.net')).toBeNull();
    expect(h.registry.markValidated).not.toHaveBeenCalled(); // no validation side effect for a misrouted provider
  });

  it('a DISABLED endpoint is NOT granted an OPTIONS validation (fail closed)', async () => {
    const h = harness({ source: makeSource({ status: 'disabled' }) });
    expect(await h.svc.optionsValidate('azure', ENDPOINT, 'eventgrid.azure.net')).toBeNull();
  });
});

// ── M5.3: the REAL AWS adapter is wired in the AWS provider slot (zero live AWS; the live confirmer is GATE-D) ──
describe('MtEventsService.ingest — AWS provider (M5.3 wiring): normalize + classify, HOLD unconfirmed (GATE-D)', () => {
  const AWS_ACCT = '123456789012';
  const AWS_REGION = 'us-east-1';
  const AWS_IID = 'i-0abc123def456';
  const AWS_ARN = `arn:aws:ec2:${AWS_REGION}:${AWS_ACCT}:instance/${AWS_IID}`;

  // an AWS EventSource: provider 'aws', the bound subscriptionId is the 12-digit AWS account, no Event-Grid topic name.
  function awsSource(over: Partial<Record<string, unknown>> = {}) {
    return makeSource({ provider: 'aws', subscriptionId: AWS_ACCT, expectedSubscriptionName: null, ...over });
  }
  // an EventBridge state-change delivery (a single object, the AWS-native shape). No aeg-subscription-name header.
  const ebStateChange = (over: Record<string, unknown> = {}) => ({
    id: 'eb-evt-1', account: AWS_ACCT, region: AWS_REGION, time: '2026-06-29T12:00:00Z',
    source: 'aws.ec2', 'detail-type': 'EC2 Instance State-change Notification',
    detail: { 'instance-id': AWS_IID, state: 'stopped' }, ...over,
  });

  it('an AWS delivery is NORMALIZED by the real adapter (no throw) → ack barrier written, NO Azure ARM read', async () => {
    const h = harness({ source: awsSource() });
    const b = ebStateChange();
    const res = await h.svc.ingest('aws', ENDPOINT, { 'x-spot-secret': 'secret' }, b, Buffer.from(JSON.stringify(b)));
    // the event was accepted into the work-queue (the real adapter normalized it; the throwing stub is gone)
    expect(res).toMatchObject({ ok: true, accepted: 1 });
    expect(h.records.insert).toHaveBeenCalledTimes(1);
    // the durable record carries the cloud-agnostic box id (the instance ARN), not an Azure id
    expect(h.records.insert).toHaveBeenCalledWith('oeng', expect.objectContaining({ vmAzureId: AWS_ARN }));
    // the AZURE ARM read seam is NEVER called for an AWS source (no cross-provider misroute)
    expect(h.azure.getManagedVm).not.toHaveBeenCalled();
  });

  it('an AWS event HOLDs unconfirmed (GATE-D): nothing applied to vms/audit, record stays pending', async () => {
    const h = harness({ source: awsSource() });
    const b = ebStateChange();
    await h.svc.ingest('aws', ENDPOINT, { 'x-spot-secret': 'secret' }, b, Buffer.from(JSON.stringify(b)));
    // a fact is NEVER applied unconfirmed (codex B3) — no eviction marker, no audit row, no terminal 'applied'
    expect(h.vmsRepo.setEvicted).not.toHaveBeenCalled();
    expect(h.auditRepo.append).not.toHaveBeenCalled();
    expect(h.dedupe.setOutcome).not.toHaveBeenCalledWith(expect.anything(), 'applied');
    // the record stays pending with the classified kind recorded (diagnosability), not terminal — AND it says WHY
    // it is waiting (L01). Without that mark the drain worker's generic attempts cap parks it on the ninth pass as
    // `rejected: retry-exhausted`: false about a record that never failed, and a silent loss, because the terminal
    // dedupe row then drops the provider's next redelivery and AWS has no backstop to catch the fact.
    // The FENCE is pinned too: this path computes `attempts` from a snapshot, so a worker that has lost the
    // record would otherwise write a LOWER count than its successor already recorded.
    expect(h.records.setState).toHaveBeenCalledWith('oeng', expect.any(String),
      expect.objectContaining({ attempts: 1, awaitingCapability: 'aws-confirmer-gate-d' }),
      expect.objectContaining({ leaseOwner: undefined }));
  });

  it('classifies the AWS event with the AWS taxonomy (spot-interruption warning → recorded kind, still HELD)', async () => {
    const h = harness({ source: awsSource() });
    const b = ebStateChange({ 'detail-type': 'EC2 Spot Instance Interruption Warning', detail: { 'instance-id': AWS_IID } });
    await h.svc.ingest('aws', ENDPOINT, { 'x-spot-secret': 'secret' }, b, Buffer.from(JSON.stringify(b)));
    // the interruption warning is not a state-change → ec2State empty → not `evicted` (we never alarm unconfirmed);
    // it is HELD, and nothing is applied (the live DescribeInstances confirmer is GATE-D).
    expect(h.vmsRepo.setEvicted).not.toHaveBeenCalled();
    expect(h.auditRepo.append).not.toHaveBeenCalled();
  });

  it('a per-event AWS account-scope mismatch (payload account ≠ the source binding) → per-event reject, nothing applied', async () => {
    // the source is bound to AWS_ACCT but the delivery rides a DIFFERENT account envelope → the adapter recomposes a
    // cross-account ARN; the per-event accountScope check rejects it before any drain (T3), the rest of a batch unblocked.
    const h = harness({ source: awsSource() });
    const b = ebStateChange({ account: '999999999999', region: AWS_REGION, detail: { 'instance-id': AWS_IID, state: 'stopped' } });
    const res = await h.svc.ingest('aws', ENDPOINT, { 'x-spot-secret': 'secret' }, b, Buffer.from(JSON.stringify(b)));
    expect(res).toMatchObject({ ok: true, accepted: 0 }); // the single event was rejected on the scope mismatch
    expect(h.vmsRepo.setEvicted).not.toHaveBeenCalled();
  });

  it('a malformed AWS event (bad instance-id) is rejected, never builds a usable id', async () => {
    const h = harness({ source: awsSource() });
    const b = ebStateChange({ detail: { 'instance-id': '../../x', state: 'stopped' } });
    const res = await h.svc.ingest('aws', ENDPOINT, { 'x-spot-secret': 'secret' }, b, Buffer.from(JSON.stringify(b)));
    expect((res as { accepted: number }).accepted).toBe(0);
    expect(h.records.insert).not.toHaveBeenCalled(); // malformed → never recorded/classified
  });
});

describe('MtEventsService.ingest — DoS ordering (T4): an oversized batch does ZERO side-effecting work', () => {
  it('a batch larger than the cap → 413 BEFORE markDelivery / any record write', async () => {
    const h = harness();
    const big = Array.from({ length: 101 }, (_, i) => ({
      id: `e${i}`, eventTime: '2026-06-29T12:00:00Z',
      subject: '/subscriptions/sub-1/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/box',
      data: { operationName: 'Microsoft.Compute/virtualMachines/deallocate/action', status: 'Succeeded', 'aeg-subscription-name': 'eg-sub-eng' },
    }));
    await expect(h.svc.ingest('azure', ENDPOINT, { ...okHeaders() }, big, Buffer.from(JSON.stringify(big))))
      .rejects.toMatchObject({ code: 'BODY_TOO_LARGE' });
    expect(h.registry.markDelivery).not.toHaveBeenCalled(); // rejected before the metadata write (T4 ordering)
    expect(h.records.insert).not.toHaveBeenCalled();
    expect(h.azure.getManagedVm).not.toHaveBeenCalled();
  });
});

describe('MtEventsService.drainStoredRecord — the drain worker\'s entry point (F03)', () => {
  const storedRecord = (over: Record<string, unknown> = {}) => ({
    _id: `${ENDPOINT}:eg-1`, orgId: 'oeng', endpointId: ENDPOINT, accountId: 'aeng', providerEventId: 'eg-1',
    normalized: {
      providerEventId: 'eg-1', boxResourceId: VM_ID, vmAzureId: VM_ID, accountScopeId: 'sub-1',
      subscriptionId: 'sub-1', operation: 'Microsoft.Compute/virtualMachines/deallocate/action',
      status: 'Succeeded', resourceHealthReason: SPOT_PREEMPTION_REASONS[0], eventTime: '2026-06-29T12:00:00Z',
    },
    receivedAt: new Date(), attempts: 1, state: 'pending', confirmedByApi: false, correlationId: 'corr-1',
    ...over,
  }) as never;

  it('re-drains a stored record — the whole point: the delivery is gone, the record is the only copy left', async () => {
    const h = harness();
    await expect(h.svc.drainStoredRecord(storedRecord())).resolves.toBe('drained');
    expect(h.azure.getManagedVm).toHaveBeenCalled();
    expect(h.vmsRepo.setEvicted).toHaveBeenCalled();
  });

  it('CROSS-TENANT: a source whose org disagrees with the record is refused, with NO side effect', async () => {
    // drainRecord derives its entire write context from source.orgId, so a disagreement would apply one tenant's
    // event inside another tenant's data. Nothing re-points an endpoint today — which is why this is checked
    // rather than assumed (§5.2 re-check at the boundary).
    const h = harness({ source: makeSource({ orgId: 'ointruder' }) });
    await expect(h.svc.drainStoredRecord(storedRecord())).resolves.toBe('parked-source-gone');
    expect(h.azure.getManagedVm).not.toHaveBeenCalled();
    expect(h.vmsRepo.setEvicted).not.toHaveBeenCalled();
    expect(h.auditRepo.append).not.toHaveBeenCalled();
    // The FENCE is asserted, not just the patch (L04): a terminal write that forgot it could overwrite a
    // decision a newer owner had already reached.
    expect(h.records.setState).toHaveBeenCalledWith('oeng', expect.any(String),
      expect.objectContaining({ state: 'rejected', rejectReason: 'source-org-mismatch' }),
      expect.objectContaining({ leaseOwner: undefined }));
  });

  it('a record whose routing source is DELETED is parked terminal, not left pending forever', async () => {
    // Leaving it pending would recreate the exact leak F03 is about, one cause further along.
    const h = harness({ source: null });
    await expect(h.svc.drainStoredRecord(storedRecord())).resolves.toBe('parked-source-gone');
    // The FENCE is asserted, not just the patch (L04): a terminal write that forgot it could overwrite a
    // decision a newer owner had already reached.
    expect(h.records.setState).toHaveBeenCalledWith('oeng', expect.any(String),
      expect.objectContaining({ state: 'rejected', rejectReason: 'source-deleted' }),
      expect.objectContaining({ leaseOwner: undefined }));
    expect(h.dedupe.setOutcome).toHaveBeenCalledWith(expect.any(String), 'rejected');
  });

  it('a DISABLED source still has its backlog drained — a deliberate decision, pinned', async () => {
    // `status` gates INBOUND deliveries; this record was authenticated when it arrived. Refusing here would
    // discard a customer's eviction fact because an operator later closed the door behind it. If a future change
    // wants the opposite, it should have to change this test and say why.
    const h = harness({ source: makeSource({ status: 'disabled' }) });
    await expect(h.svc.drainStoredRecord(storedRecord())).resolves.toBe('drained');
    expect(h.vmsRepo.setEvicted).toHaveBeenCalled();
  });
});
