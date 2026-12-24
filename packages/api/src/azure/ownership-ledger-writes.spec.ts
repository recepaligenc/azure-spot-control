/**
 * The Azure services' ownership writes THROUGH THE LEDGER (design §13.4, AC1 / AC3): intent recorded with a deadline
 * before the send, the send refused after the deadline, the answer classified and recorded, the effect verified —
 * for a VM tag write (Tags API), a disk tag update (long-running, poller stored and resumed) and a public-IP tag update
 * (`updateTags`, synchronous). The registry is an in-memory fake that interprets the ledger's own pipelines; that those
 * pipelines mean the same on a real server is `test/ownership-ledger.e2e-spec.ts`. ZERO live Azure: every SDK client is
 * a fake behind `clientFor`, every REST call a `fetch` spy.
 */
import { AzureComputeService } from './azure-compute.service';
import { AzureDiskService, DiskTagPollPendingError } from './azure-disk.service';
import { AzureNetworkService } from './azure-network.service';
import { OwnershipWriteAnswerError } from './ownership-write-token';
import { SafeAzureError } from './azure-error';
import { MANAGED_BY_VALUE, TAG } from './vm-tags';
import { OperationLostError } from '../org/ownership/ownership-fence';
import {
  ISSUE_WINDOW_MS, LedgerSendRefusedError, ledgerToken, sessionOf, ticketFromEntry,
  type LedgerClocks,
} from '../org/ownership/ownership-ledger';
import { fakeLedgerRegistry } from '../org/ownership/__test-support__/ledger-fake-registry';

const account = { id: 'a1', subscriptionId: 's1', source: 'cli' } as never;
const NONCE = 'n' + 'a'.repeat(24);
const THEIRS = 'n' + 'f'.repeat(24);
const CLAIM = { [TAG.managedBy]: MANAGED_BY_VALUE, [TAG.spotOrg]: NONCE };
const SCOPE = { subscriptionId: 's1', resourceGroup: 'rg' };
const VM_ID = '/subscriptions/s1/resourcegroups/rg/providers/microsoft.compute/virtualmachines/box';

const originalGate = process.env.ALLOW_LIVE_TAG_WRITES;
beforeEach(() => { process.env.ALLOW_LIVE_TAG_WRITES = 'true'; });
afterEach(() => { jest.restoreAllMocks(); if (originalGate === undefined) delete process.env.ALLOW_LIVE_TAG_WRITES; else process.env.ALLOW_LIVE_TAG_WRITES = originalGate; });

/** A ledger token over the fake registry, with clocks the test owns (wall = the fake server's `now`, mono from 0). */
function ledger(reg = fakeLedgerRegistry()) {
  const c: LedgerClocks & { wall: number; mono: number } = { wall: reg.now.value.getTime(), mono: 1_000, wallNow: () => c.wall, monoNow: () => c.mono };
  return { reg, c, token: ledgerToken(reg.repo, reg.session, c) };
}
const rest = (statusCode: number) => Object.assign(new Error(`HTTP ${statusCode}`), { name: 'RestError', statusCode });
const donePoller = () => ({ isDone: () => true, toString: () => '{"state":{"status":"succeeded"}}', getOperationState: () => ({ status: 'succeeded' }), pollUntilDone: async () => ({}) });

// ── VM tags (Tags API) ───────────────────────────────────────────────────────────────────────────────────────────────
describe('claimUnmanagedVm through the ledger', () => {
  function compute(gets: Array<Record<string, unknown>>, res: { ok?: boolean; status?: number } | Error = {}) {
    const svc = new AzureComputeService();
    const get = jest.fn();
    for (const g of gets) get.mockResolvedValueOnce(g);
    get.mockResolvedValue(gets[gets.length - 1]);
    jest.spyOn(svc as never, 'clientFor').mockReturnValue({ virtualMachines: { get } } as never);
    const order: string[] = [];
    const getManagementToken = jest.spyOn(svc, 'getManagementToken').mockImplementation(async () => { order.push('bearer'); return 'tok'; });
    const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation((async () => {
      order.push('send');
      if (res instanceof Error) throw res;
      return { ok: res.ok ?? (res.status === undefined || res.status < 400), status: res.status ?? 200, text: async () => 'body' };
    }) as never);
    return { svc, get, fetchSpy, getManagementToken, order };
  }
  const unmanaged = { tags: { keep: 'me' }, priority: 'Spot' };
  const claimed = { tags: { keep: 'me', ...CLAIM } };

  it('happy path: bearer (15 s abort) BEFORE the intent, then intent → issuedAt → landed → verified, in that order', async () => {
    const { reg, token } = ledger();
    const { svc, getManagementToken, order, fetchSpy } = compute([unmanaged, claimed]);
    const intentAt = jest.spyOn(reg.repo, 'fencedStep');
    await svc.claimUnmanagedVm(account, 'rg', 'box', CLAIM, token);
    // step 0 first: the bearer fetch carries its own abort and precedes any ledger step
    expect(getManagementToken.mock.calls[0][1]).toBeInstanceOf(AbortSignal);
    expect(order).toEqual(['bearer', 'send']);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(intentAt.mock.calls).toHaveLength(4); // intent, issuedAt, answer, verified
    const [e] = reg.entries();
    expect(e).toMatchObject({
      seq: 0, kind: 'vm-tags-merge', state: 'verified', resourceId: `${VM_ID}`, answer: { status: 200 },
      intent: { operation: 'Merge', tags: [{ key: TAG.managedBy, value: MANAGED_BY_VALUE }, { key: TAG.spotOrg, value: NONCE }] },
      evidence: { rule: 'claimedByOrg', claimedByUs: true },
    });
    expect(e.issuedAt).toBeInstanceOf(Date);
    expect(e.issueBy).toEqual(new Date(reg.now.value.getTime() + ISSUE_WINDOW_MS));
  });

  it('the bearer-token failure is a failure BEFORE any ledger entry (nothing recorded, nothing sent)', async () => {
    const { reg, token } = ledger();
    const { svc, fetchSpy } = compute([unmanaged, claimed]);
    jest.spyOn(svc, 'getManagementToken').mockRejectedValue(new Error('token fetch aborted'));
    await expect(svc.claimUnmanagedVm(account, 'rg', 'box', CLAIM, token)).rejects.toThrow('token fetch aborted');
    expect(reg.steps).toHaveLength(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('a refusal before the write (already managed) records NOTHING: no intent exists for a write that never started', async () => {
    const { reg, token } = ledger();
    const { svc, fetchSpy } = compute([{ tags: { [TAG.managedBy]: MANAGED_BY_VALUE }, priority: 'Spot' }]);
    await expect(svc.claimUnmanagedVm(account, 'rg', 'box', CLAIM, token)).rejects.toThrow(/already managed/);
    expect(reg.steps).toHaveLength(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('WALL clock past issueBy at the send → the send is REFUSED, recorded unsent, nothing reaches the network', async () => {
    const { reg, c, token } = ledger();
    const { svc, fetchSpy } = compute([unmanaged, claimed]);
    c.wall += ISSUE_WINDOW_MS + 1; // a stepped / lagging wall clock: the deadline has passed by the time the attempt checks
    const err = await svc.claimUnmanagedVm(account, 'rg', 'box', CLAIM, token).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LedgerSendRefusedError);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(reg.entries()[0]).toMatchObject({ state: 'unsent' });
    expect(reg.entries()[0].issuedAt).toBeUndefined();
  });

  it('MONOTONIC clock past the window (a stalled process) → refused even though the wall clock is fine', async () => {
    const { reg, c, token } = ledger();
    const { svc, fetchSpy } = compute([unmanaged, claimed]);
    const orig = reg.repo.fencedStep.bind(reg.repo);
    let n = 0;
    (reg.repo as { fencedStep: unknown }).fencedStep = async (...a: Parameters<typeof orig>) => { const r = await orig(...a); if (++n === 1) c.mono += ISSUE_WINDOW_MS + 1; return r; }; // the process stalls after the intent
    await expect(svc.claimUnmanagedVm(account, 'rg', 'box', CLAIM, token)).rejects.toBeInstanceOf(LedgerSendRefusedError);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(reg.entries()[0].state).toBe('unsent');
  });

  it('the intent loses the fence (another attempt owns the operation) → OperationLostError and NO send', async () => {
    const reg = fakeLedgerRegistry({ attempt: 'att-2' });
    const { token } = ledger(reg);
    const stale = ledgerToken(reg.repo, { ...reg.session, attempt: 'att-1' });
    const { svc, fetchSpy } = compute([unmanaged, claimed]);
    await expect(svc.claimUnmanagedVm(account, 'rg', 'box', CLAIM, stale)).rejects.toBeInstanceOf(OperationLostError);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(token).toBeDefined();
  });

  it.each([
    [400, 'rejected', undefined], [403, 'rejected', undefined], [404, 'rejected', undefined], [409, 'rejected', undefined], [412, 'rejected', undefined], [422, 'rejected', undefined],
    [408, 'rejected', true], [429, 'rejected', true],
  ] as const)('an answered %i → rejected%s; the attempt may go on (not ended)', async (status, state, throttled) => {
    const { reg, token } = ledger();
    const { svc } = compute([unmanaged, claimed], { ok: false, status });
    const err = await svc.claimUnmanagedVm(account, 'rg', 'box', CLAIM, token).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OwnershipWriteAnswerError);
    expect((err as OwnershipWriteAnswerError).answer).toMatchObject({ state, status });
    expect((err as Error).message).toMatch(new RegExp(`tag Merge on box failed \\(HTTP ${status}\\)`));
    expect(reg.entries()[0]).toMatchObject({ state, answer: { status } });
    if (throttled) expect(reg.entries()[0].throttled).toBe(true); else expect(reg.entries()[0].throttled).toBeUndefined();
    expect(reg.doc.op.attempt).toBe('att-1');
  });

  it.each([[500], [502], [503], [504]])('a %i is UNKNOWN: recorded, the attempt ENDS (attempt → none), nothing further is written', async (status) => {
    const { reg, token } = ledger();
    const { svc, get } = compute([unmanaged, claimed], { ok: false, status });
    const err = await svc.claimUnmanagedVm(account, 'rg', 'box', CLAIM, token).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OwnershipWriteAnswerError);
    expect((err as OwnershipWriteAnswerError).answer).toMatchObject({ state: 'unknown', reason: 'http-5xx' });
    expect(reg.entries()[0].state).toBe('unknown');
    expect(reg.doc.op.attempt).toBe('none');
    get.mockReset(); get.mockResolvedValue(unmanaged); // a retry by the same (ended) attempt sees an unmanaged VM again
    const steps = reg.steps.length;
    await expect(svc.claimUnmanagedVm(account, 'rg', 'box', CLAIM, token)).rejects.toThrow(/has ended/); // the ended attempt writes no further entry
    expect(reg.steps).toHaveLength(steps);
  });

  it.each([
    ['a timeout', Object.assign(new Error('The operation timed out'), { name: 'TimeoutError' }), 'timeout'],
    ['an abort', Object.assign(new Error('aborted'), { name: 'AbortError' }), 'abort'],
    ['a network failure', new TypeError('fetch failed'), 'network'],
  ])('%s is UNKNOWN (the request may have landed) — recorded and thrown typed, never swallowed', async (_n, failure, reason) => {
    const { reg, token } = ledger();
    const { svc } = compute([unmanaged, claimed], failure);
    const err = await svc.claimUnmanagedVm(account, 'rg', 'box', CLAIM, token).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OwnershipWriteAnswerError);
    expect((err as OwnershipWriteAnswerError).answer).toEqual({ state: 'unknown', reason });
    expect(reg.entries()[0]).toMatchObject({ state: 'unknown', answer: { reason } });
    expect(reg.doc.op.attempt).toBe('none');
  });

  it('a landed write whose verification read shows ANOTHER org stays `landed` (not verified) and the claim is refused', async () => {
    const { reg, token } = ledger();
    const { svc } = compute([unmanaged, { tags: { [TAG.managedBy]: MANAGED_BY_VALUE, [TAG.spotOrg]: THEIRS } }]);
    await expect(svc.claimUnmanagedVm(account, 'rg', 'box', CLAIM, token)).rejects.toBeInstanceOf(SafeAzureError);
    expect(reg.entries()[0].state).toBe('landed');
  });
});

describe('removeTags (ownership keys) through the ledger', () => {
  function compute(gets: Array<Record<string, unknown>>, status = 200) {
    const svc = new AzureComputeService();
    const get = jest.fn();
    for (const g of gets) get.mockResolvedValueOnce(g);
    get.mockResolvedValue(gets[gets.length - 1]);
    jest.spyOn(svc as never, 'clientFor').mockReturnValue({ virtualMachines: { get } } as never);
    jest.spyOn(svc, 'getManagementToken').mockResolvedValue('tok');
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue({ ok: status < 400, status, text: async () => '' } as never);
    return { svc, fetchSpy };
  }
  it('Delete of every spelling → landed → a fresh read shows none left → verified', async () => {
    const { reg, token } = ledger();
    const { svc } = compute([{ tags: { ManagedBy: MANAGED_BY_VALUE, managedBy: MANAGED_BY_VALUE, keep: 'me' } }, { tags: { keep: 'me' } }]);
    await svc.removeTags(account, 'rg', 'box', [TAG.managedBy], token);
    expect(reg.entries()[0]).toMatchObject({ kind: 'vm-tags-delete', state: 'verified', intent: { operation: 'Delete', tags: expect.arrayContaining([{ key: 'ManagedBy', value: MANAGED_BY_VALUE }, { key: 'managedBy', value: MANAGED_BY_VALUE }]) } });
  });
  it('a key still present on the verification read → the removal is NOT confirmed; the entry stays landed', async () => {
    const { reg, token } = ledger();
    const { svc } = compute([{ tags: { managedBy: MANAGED_BY_VALUE } }, { tags: { managedBy: MANAGED_BY_VALUE } }]);
    await expect(svc.removeTags(account, 'rg', 'box', [TAG.managedBy], token)).rejects.toThrow(/could not be confirmed/);
    expect(reg.entries()[0].state).toBe('landed');
  });
  it('nothing to remove → no write and no ledger entry', async () => {
    const { reg, token } = ledger();
    const { svc, fetchSpy } = compute([{ tags: { keep: 'me' } }]);
    await svc.removeTags(account, 'rg', 'box', [TAG.managedBy], token);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(reg.steps).toHaveLength(0);
  });
  it('a 403 on the Delete is rejected, recorded, thrown typed', async () => {
    const { reg, token } = ledger();
    const { svc } = compute([{ tags: { managedBy: MANAGED_BY_VALUE } }], 403);
    await expect(svc.removeTags(account, 'rg', 'box', [TAG.managedBy], token)).rejects.toBeInstanceOf(OwnershipWriteAnswerError);
    expect(reg.entries()[0]).toMatchObject({ state: 'rejected', answer: { status: 403 } });
  });
});

// ── disks (long-running) ─────────────────────────────────────────────────────────────────────────────────────────────
describe('stampOrgOnVmDisks through the ledger', () => {
  const DISK = '/subscriptions/s1/resourceGroups/rg/providers/Microsoft.Compute/disks/d0';
  function disks(opts: { begin: (rg: string, name: string, body: { tags: Record<string, string> }, o: unknown) => Promise<unknown>; initial?: Record<string, string> }) {
    const svc = new AzureDiskService();
    let tags = opts.initial ?? {};
    const get = jest.fn(async () => ({ tags }));
    const beginUpdate = jest.fn(async (rg: string, name: string, body: { tags: Record<string, string> }, o: unknown) => {
      const poller = await opts.begin(rg, name, body, o);
      tags = body.tags; // the write applies at Azure
      return poller;
    });
    const clientFor = jest.spyOn(svc as never, 'clientFor').mockReturnValue({ disks: { get, beginUpdate } } as never);
    jest.spyOn(svc, 'listDisks').mockResolvedValue([{ id: DISK, name: 'd0', role: 'data', sizeGiB: 64, sku: 'Premium_LRS', lun: 0, monthlyCost: null, currency: 'USD' } as never]);
    return { svc, get, beginUpdate, clientFor, setTags: (t: Record<string, string>) => { tags = t; } };
  }

  it('uses a NO-RETRY client (an SDK retry would be an unrecorded second send after the deadline)', async () => {
    const { token } = ledger();
    const { svc, clientFor } = disks({ begin: async () => donePoller() });
    await svc.stampOrgOnVmDisks(account, 'rg', 'box', NONCE, SCOPE, token);
    expect(clientFor).toHaveBeenCalledWith(account, { noRetry: true });
  });

  it('a synchronous 200 (poller already done): intent → landed → verified, with NO accepted step and the 30 s abort on the request', async () => {
    const { reg, token } = ledger();
    const { svc, beginUpdate } = disks({ begin: async () => donePoller() });
    await svc.stampOrgOnVmDisks(account, 'rg', 'box', NONCE, SCOPE, token);
    expect(beginUpdate.mock.calls[0][3]).toMatchObject({ abortSignal: expect.any(AbortSignal) });
    expect(beginUpdate.mock.calls[0][2]).toEqual({ tags: CLAIM });
    const [e] = reg.entries();
    expect(e).toMatchObject({ kind: 'disk-tags', state: 'verified', resourceId: DISK.toLowerCase() });
    expect(e.poller).toBeUndefined();
  });

  it('AC3: an ACCEPTED request stores the serialized poller BEFORE polling begins; then polls to terminal → landed → verified', async () => {
    const { reg, token } = ledger();
    let storedWhenPolling: unknown;
    const running = {
      isDone: () => false, toString: () => '{"state":{"status":"running","config":{"operationLocation":"https://op"}}}', getOperationState: () => ({ status: 'running' }),
      pollUntilDone: async () => { storedWhenPolling = reg.entries()[0]; return {}; },
    };
    const { svc } = disks({ begin: async () => running });
    await svc.stampOrgOnVmDisks(account, 'rg', 'box', NONCE, SCOPE, token);
    expect(storedWhenPolling).toMatchObject({ state: 'accepted', poller: running.toString() });
    expect(reg.entries()[0]).toMatchObject({ state: 'verified', poller: running.toString() });
  });

  it('polling INTERRUPTED (our abort / a network error while polling) leaves the entry ACCEPTED with its poller; the attempt stops, nothing is claimed', async () => {
    const { reg, token } = ledger();
    const running = {
      isDone: () => false, toString: () => 'POLLER', getOperationState: () => ({ status: 'running' }),
      pollUntilDone: async () => { throw Object.assign(new Error('aborted'), { name: 'AbortError' }); },
    };
    const { svc } = disks({ begin: async () => running });
    await expect(svc.stampOrgOnVmDisks(account, 'rg', 'box', NONCE, SCOPE, token)).rejects.toBeInstanceOf(DiskTagPollPendingError);
    expect(reg.entries()[0]).toMatchObject({ state: 'accepted', poller: 'POLLER' });
    expect(reg.doc.op.attempt).toBe('att-1'); // not an answer: the operation is still running at Azure
  });

  it('a terminal FAILED operation is rejected (lro-failed), recorded and thrown typed', async () => {
    const { reg, token } = ledger();
    let status = 'running';
    const running = {
      isDone: () => false, toString: () => 'POLLER', getOperationState: () => ({ status }),
      pollUntilDone: async () => { status = 'failed'; throw new Error('The long-running operation has failed'); },
    };
    const { svc } = disks({ begin: async () => running });
    const err = await svc.stampOrgOnVmDisks(account, 'rg', 'box', NONCE, SCOPE, token).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OwnershipWriteAnswerError);
    expect((err as OwnershipWriteAnswerError).answer).toEqual({ state: 'rejected', reason: 'lro-failed' });
    expect(reg.entries()[0]).toMatchObject({ state: 'rejected', answer: { reason: 'lro-failed' } });
  });

  it.each([
    ['a 403 before acceptance', rest(403), 'rejected', true],
    ['a 429 before acceptance', rest(429), 'rejected', true],
    ['a 503 (no acceptance received)', rest(503), 'unknown', false],
    ['a timeout (no acceptance received)', Object.assign(new Error('t'), { name: 'TimeoutError' }), 'unknown', false],
    ['a network failure (no acceptance received)', new TypeError('fetch failed'), 'unknown', false],
  ])('beginUpdate throws %s → %s', async (_n, failure, state, attemptAlive) => {
    const { reg, token } = ledger();
    const { svc } = disks({ begin: async () => { throw failure; } });
    const err = await svc.stampOrgOnVmDisks(account, 'rg', 'box', NONCE, SCOPE, token).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OwnershipWriteAnswerError);
    expect(reg.entries()[0].state).toBe(state);
    expect(reg.doc.op.attempt).toBe(attemptAlive ? 'att-1' : 'none');
  });

  it('AC3: a crash between ACCEPTANCE and storing the poller leaves the entry `issuing` — still unresolved, read later as unknown', async () => {
    const { reg, token } = ledger();
    const running = { isDone: () => false, toString: () => 'POLLER', getOperationState: () => ({ status: 'running' }), pollUntilDone: async () => ({}) };
    const { svc } = disks({ begin: async () => { // Azure accepts; the process then dies before the accepted step lands
      const orig = reg.repo.fencedStep.bind(reg.repo);
      (reg.repo as { fencedStep: unknown }).fencedStep = async (k: Parameters<typeof orig>[0], w: Parameters<typeof orig>[1]) => { if (reg.entries()[0]?.state === 'issuing' && reg.steps.length >= 2) throw new Error('process died'); return orig(k, w); };
      return running;
    } });
    await expect(svc.stampOrgOnVmDisks(account, 'rg', 'box', NONCE, SCOPE, token)).rejects.toThrow();
    const e = reg.entries()[0];
    expect(e.state).toBe('issuing');
    expect(e.poller).toBeUndefined();
  });

  it('the deadline passed → refused unsent, beginUpdate never called', async () => {
    const { reg, c, token } = ledger();
    const { svc, beginUpdate } = disks({ begin: async () => donePoller() });
    c.wall += ISSUE_WINDOW_MS + 5;
    await expect(svc.stampOrgOnVmDisks(account, 'rg', 'box', NONCE, SCOPE, token)).rejects.toBeInstanceOf(LedgerSendRefusedError);
    expect(beginUpdate).not.toHaveBeenCalled();
    expect(reg.entries()[0].state).toBe('unsent');
  });

  it('a disk already carrying OUR claim records nothing; one carrying ANOTHER owner\'s tag records nothing and is reported', async () => {
    const mine = ledger();
    const a = disks({ begin: async () => donePoller(), initial: { ...CLAIM } });
    await a.svc.stampOrgOnVmDisks(account, 'rg', 'box', NONCE, SCOPE, mine.token);
    expect(mine.reg.steps).toHaveLength(0);
    const foreign = ledger();
    const b = disks({ begin: async () => donePoller(), initial: { [TAG.spotOrg]: THEIRS } });
    await expect(b.svc.stampOrgOnVmDisks(account, 'rg', 'box', NONCE, SCOPE, foreign.token)).rejects.toThrow(/another owner's tag/);
    expect(foreign.reg.steps).toHaveLength(0);
    expect(b.beginUpdate).not.toHaveBeenCalled();
  });

  it('the read-modify-write replaces the WHOLE tag map: another tag on the disk is carried over from OUR read (the stated residual)', async () => {
    const { token } = ledger();
    const { svc, beginUpdate } = disks({ begin: async () => donePoller(), initial: { keep: 'me' } });
    await svc.stampOrgOnVmDisks(account, 'rg', 'box', NONCE, SCOPE, token);
    expect(beginUpdate.mock.calls[0][2]).toEqual({ tags: { keep: 'me', ...CLAIM } });
  });

  describe('resumeDiskTagPoller — a successor resumes a stored poller to its real outcome', () => {
    function resumer(poller: unknown) {
      const svc = new AzureDiskService();
      const beginUpdate = jest.fn(async () => poller);
      jest.spyOn(svc as never, 'clientFor').mockReturnValue({ disks: { beginUpdate } } as never);
      return { svc, beginUpdate };
    }
    it('passes the stored state as resumeFrom, sends no body of its own, and returns landed when the operation succeeded', async () => {
      const { svc, beginUpdate } = resumer({ isDone: () => false, getOperationState: () => ({ status: 'running' }), toString: () => 'P', pollUntilDone: async () => ({}) });
      const answer = await svc.resumeDiskTagPoller(account, 'rg', 'd0', 'STORED');
      expect(answer).toEqual({ state: 'landed' });
      expect(beginUpdate).toHaveBeenCalledWith('rg', 'd0', {}, expect.objectContaining({ resumeFrom: 'STORED' }));
    });
    it('an already-finished poller answers at once; a failed one is rejected (lro-failed)', async () => {
      expect(await resumer({ isDone: () => true, getOperationState: () => ({ status: 'succeeded' }) }).svc.resumeDiskTagPoller(account, 'rg', 'd0', 'S')).toEqual({ state: 'landed' });
      expect(await resumer({ isDone: () => true, getOperationState: () => ({ status: 'failed' }) }).svc.resumeDiskTagPoller(account, 'rg', 'd0', 'S')).toEqual({ state: 'rejected', reason: 'lro-failed' });
    });
    it('interrupted polling → DiskTagPollPendingError (the entry stays accepted)', async () => {
      const p = { isDone: () => false, getOperationState: () => ({ status: 'running' }), toString: () => 'P', pollUntilDone: async () => { throw new Error('socket'); } };
      await expect(resumer(p).svc.resumeDiskTagPoller(account, 'rg', 'd0', 'S')).rejects.toBeInstanceOf(DiskTagPollPendingError);
    });
    it('refuses an empty stored poller', async () => {
      await expect(resumer({}).svc.resumeDiskTagPoller(account, 'rg', 'd0', '')).rejects.toThrow(/stored poller/);
    });
    it('needs no ledger token and no GATE-D flag: it polls, it sends no write', async () => {
      delete process.env.ALLOW_LIVE_TAG_WRITES;
      const { svc } = resumer({ isDone: () => true, getOperationState: () => ({ status: 'succeeded' }) });
      await expect(svc.resumeDiskTagPoller(account, 'rg', 'd0', 'S')).resolves.toEqual({ state: 'landed' });
    });
    it('end to end with the ledger: an accepted entry is resumed and its real outcome recorded through a rebuilt ticket', async () => {
      const reg = fakeLedgerRegistry({ attempt: 'none', writes: [{ seq: 0, kind: 'disk-tags', resourceId: DISK.toLowerCase(), intent: {}, state: 'accepted', poller: 'STORED', issueBy: new Date(Date.now() - 3_600_000) }] });
      const view = (await reg.repo.get(VM_ID))!;
      const session = sessionOf(view);
      const entry = view.op!.writes[0];
      const answer = await resumer({ isDone: () => true, getOperationState: () => ({ status: 'succeeded' }) }).svc.resumeDiskTagPoller(account, 'rg', 'd0', entry.poller!);
      await ticketFromEntry(reg.repo, session, entry).recordAnswer(answer);
      expect(reg.entries()[0].state).toBe('landed');
    });
  });
});

// ── public IPs (updateTags, synchronous) ─────────────────────────────────────────────────────────────────────────────
describe('stampOrgOnPublicIp through the ledger', () => {
  function network(opts: { update?: () => Promise<unknown>; initial?: Record<string, string> } = {}) {
    const svc = new AzureNetworkService();
    let tags = opts.initial ?? {};
    const get = jest.fn(async () => ({ tags }));
    const updateTags = jest.fn(async (_rg: string, _name: string, body: { tags: Record<string, string> }) => {
      await (opts.update ?? (async () => ({})))();
      tags = body.tags;
      return {};
    });
    const clientFor = jest.spyOn(svc as never, 'clientFor').mockReturnValue({ publicIPAddresses: { get, updateTags } } as never);
    jest.spyOn(svc, 'describe').mockResolvedValue({ network: {} as never, refs: { publicIpRg: 'rg', publicIpName: 'pip1' } as never });
    return { svc, updateTags, get, clientFor };
  }
  const PIP = '/subscriptions/s1/resourcegroups/rg/providers/microsoft.network/publicipaddresses/pip1';

  it('uses `publicIPAddresses.updateTags` (a tags-only PATCH — no full-resource PUT) on a no-retry client; landed → verified', async () => {
    const { reg, token } = ledger();
    const { svc, updateTags, clientFor } = network();
    await svc.stampOrgOnPublicIp(account, '/nic', NONCE, SCOPE, token);
    expect(clientFor).toHaveBeenCalledWith(account, { noRetry: true });
    expect(updateTags).toHaveBeenCalledWith('rg', 'pip1', { tags: CLAIM }, { abortSignal: expect.any(AbortSignal) });
    expect(reg.entries()[0]).toMatchObject({ kind: 'ip-tags', state: 'verified', resourceId: PIP, answer: {}, evidence: { rule: 'carriesOrgClaim' } });
    expect(reg.entries()[0].poller).toBeUndefined(); // synchronous in the SDK: there is no poller to store
  });
  it('the other tags on the IP are carried over from OUR read, replaced as a map (never a full-resource body)', async () => {
    const { token } = ledger();
    const { svc, updateTags } = network({ initial: { keep: 'me' } });
    await svc.stampOrgOnPublicIp(account, '/nic', NONCE, SCOPE, token);
    expect(updateTags.mock.calls[0][2]).toEqual({ tags: { keep: 'me', ...CLAIM } });
  });
  it.each([
    ['a 403', rest(403), 'rejected'], ['a 429', rest(429), 'rejected'], ['a 500', rest(500), 'unknown'],
    ['a timeout', Object.assign(new Error('t'), { name: 'TimeoutError' }), 'unknown'], ['a network failure', new TypeError('fetch failed'), 'unknown'],
  ])('%s → %s, recorded and thrown typed', async (_n, failure, state) => {
    const { reg, token } = ledger();
    const { svc } = network({ update: async () => { throw failure; } });
    await expect(svc.stampOrgOnPublicIp(account, '/nic', NONCE, SCOPE, token)).rejects.toBeInstanceOf(OwnershipWriteAnswerError);
    expect(reg.entries()[0].state).toBe(state);
    expect(reg.doc.op.attempt).toBe(state === 'unknown' ? 'none' : 'att-1');
  });
  it('the deadline passed → refused unsent, updateTags never called', async () => {
    const { reg, c, token } = ledger();
    const { svc, updateTags } = network();
    c.wall += ISSUE_WINDOW_MS + 5;
    await expect(svc.stampOrgOnPublicIp(account, '/nic', NONCE, SCOPE, token)).rejects.toBeInstanceOf(LedgerSendRefusedError);
    expect(updateTags).not.toHaveBeenCalled();
    expect(reg.entries()[0].state).toBe('unsent');
  });
  it('a verification read that does not show the claim → landed but NOT verified, and it says so', async () => {
    const { reg, token } = ledger();
    const { svc, get } = network();
    get.mockResolvedValueOnce({ tags: {} }).mockResolvedValue({ tags: {} }); // the write "landed" but the read shows nothing
    await expect(svc.stampOrgOnPublicIp(account, '/nic', NONCE, SCOPE, token)).rejects.toThrow(/could not be confirmed/);
    expect(reg.entries()[0].state).toBe('landed');
  });
  it('another owner\'s IP, an already-claimed IP and a private VM record nothing', async () => {
    const a = ledger();
    await network({ initial: { [TAG.spotOrg]: THEIRS } }).svc.stampOrgOnPublicIp(account, '/nic', NONCE, SCOPE, a.token).catch(() => undefined);
    const b = ledger();
    await network({ initial: { ...CLAIM } }).svc.stampOrgOnPublicIp(account, '/nic', NONCE, SCOPE, b.token);
    const c2 = ledger();
    const priv = network();
    (priv.svc.describe as jest.Mock).mockResolvedValue({ network: {} as never, refs: {} as never });
    await priv.svc.stampOrgOnPublicIp(account, '/nic', NONCE, SCOPE, c2.token);
    expect([a.reg.steps.length, b.reg.steps.length, c2.reg.steps.length]).toEqual([0, 0, 0]);
  });
});
