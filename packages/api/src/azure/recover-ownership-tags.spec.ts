/**
 * `AzureComputeService.recoverOwnershipTags` — the tag-drift recovery write (design/MULTI-TENANT-DESIGN.md §14.3-§14.4).
 * ZERO live Azure: the SDK client is a fake behind `clientFor`, the Tags API a `fetch` spy, the registry an in-memory
 * fake that interprets the ledger's own pipelines (`ledger-fake-registry.ts`).
 *
 * What is proved here: the ledger token is required before anything is read; the SECOND check of the proof runs on a read
 * taken UNDER the per-VM mutex and refuses (recording nothing, sending nothing) when the machine, the owner, the scope,
 * the kind or the shape changed; the write is the right Merge for each case; the post-write read decides `verified`;
 * and the live write stays behind `ALLOW_LIVE_TAG_WRITES` (AC9).
 */
import { AzureComputeService } from './azure-compute.service';
import { ClaimRefusedBeforeWriteError, SafeAzureError } from './azure-error';
import { LiveTagWriteGatedError } from './live-tag-write-gate';
import { LedgerTokenRequiredError, OwnershipWriteAnswerError } from './ownership-write-token';
import { MANAGED_BY_VALUE, TAG } from './vm-tags';
import { ledgerToken, type LedgerClocks } from '../org/ownership/ownership-ledger';
import { RecoveryRefusedBeforeWriteError, recoveryPatch, type RecoveryExpect } from '../org/ownership/recovery-proof';
import { fakeLedgerRegistry } from '../org/ownership/__test-support__/ledger-fake-registry';

const account = { id: 'a1', subscriptionId: 's1', source: 'cli' } as never;
const NONCE = 'n' + 'a'.repeat(24);
const THEIRS = 'n' + 'f'.repeat(24);
const VM_ID = '/subscriptions/s1/resourcegroups/rg/providers/microsoft.compute/virtualmachines/box';
const A: RecoveryExpect = { kind: 'recover-a', nonce: NONCE, instanceId: 'inst-1', mirroredPriority: 'spot', scopeRg: null };
const B: RecoveryExpect = { ...A, kind: 'recover-b', mirroredPriority: 'on-demand' };

const originalGate = process.env.ALLOW_LIVE_TAG_WRITES;
beforeEach(() => { process.env.ALLOW_LIVE_TAG_WRITES = 'true'; });
afterEach(() => { jest.restoreAllMocks(); if (originalGate === undefined) delete process.env.ALLOW_LIVE_TAG_WRITES; else process.env.ALLOW_LIVE_TAG_WRITES = originalGate; });

function ledger() {
  const reg = fakeLedgerRegistry();
  const c: LedgerClocks & { wall: number; mono: number } = { wall: reg.now.value.getTime(), mono: 1_000, wallNow: () => c.wall, monoNow: () => c.mono };
  return { reg, token: ledgerToken(reg.repo, reg.session, c) };
}

/** A fake VM read: `gets` are returned in order (the last one repeats). `vm()` shapes a read of the machine. */
const vm = (tags: Record<string, unknown>, over: Record<string, unknown> = {}) => ({ id: VM_ID, name: 'box', vmId: 'inst-1', priority: 'Spot', tags, ...over });
function compute(gets: Array<Record<string, unknown>>, res: { ok?: boolean; status?: number } | Error = {}) {
  const svc = new AzureComputeService();
  const get = jest.fn();
  for (const g of gets) get.mockResolvedValueOnce(g);
  get.mockResolvedValue(gets[gets.length - 1]);
  jest.spyOn(svc as never, 'clientFor').mockReturnValue({ virtualMachines: { get } } as never);
  const getManagementToken = jest.spyOn(svc, 'getManagementToken').mockResolvedValue('tok');
  const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation((async () => {
    if (res instanceof Error) throw res;
    return { ok: res.ok ?? (res.status === undefined || res.status < 400), status: res.status ?? 200, text: async () => 'body' };
  }) as never);
  return { svc, get, fetchSpy, getManagementToken };
}
const sentBody = (fetchSpy: jest.SpyInstance) => JSON.parse((fetchSpy.mock.calls[0][1] as { body: string }).body);

describe('recoverOwnershipTags — case A (spotOrg stripped) and case B (a drifted on-demand box)', () => {
  it('case A: Merge of spotOrg ALONE through the ledger; the post-write read verifies it by the shared read rule', async () => {
    const { reg, token } = ledger();
    const { svc, fetchSpy } = compute([vm({ managedBy: MANAGED_BY_VALUE, keep: 'me' }), vm({ managedBy: MANAGED_BY_VALUE, spotOrg: NONCE, keep: 'me' })]);
    await svc.recoverOwnershipTags(account, 'rg', 'box', recoveryPatch('recover-a', NONCE), token, A);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(sentBody(fetchSpy)).toEqual({ operation: 'Merge', properties: { tags: { spotOrg: NONCE } } }); // unrelated and managedBy keys untouched
    expect(reg.entries()).toHaveLength(1);
    expect(reg.entries()[0]).toMatchObject({
      kind: 'vm-tags-merge', state: 'verified', resourceId: VM_ID, answer: { status: 200 },
      intent: { operation: 'Merge', tags: [{ key: TAG.spotOrg, value: NONCE }] },
      evidence: { rule: 'claimedByOrg', claimedByUs: true, tagNames: [TAG.spotOrg] },
    });
  });

  it('case B: Merge of managedBy AND spotOrg on an on-demand box', async () => {
    const { reg, token } = ledger();
    const claimed = { managedBy: MANAGED_BY_VALUE, spotOrg: NONCE };
    const { svc, fetchSpy } = compute([vm({}, { priority: undefined }), vm(claimed, { priority: undefined })]); // Azure omits the priority of a Regular VM
    await svc.recoverOwnershipTags(account, 'rg', 'box', recoveryPatch('recover-b', NONCE), token, B);
    expect(sentBody(fetchSpy)).toEqual({ operation: 'Merge', properties: { tags: { managedBy: MANAGED_BY_VALUE, spotOrg: NONCE } } });
    expect(reg.entries()[0]).toMatchObject({ state: 'verified', intent: { tags: [{ key: TAG.managedBy, value: MANAGED_BY_VALUE }, { key: TAG.spotOrg, value: NONCE }] } });
  });
});

describe('recoverOwnershipTags — the ledger token and the second check (nothing recorded, nothing sent)', () => {
  it('without a ledger token it refuses BEFORE it reads or writes anything (OP-28)', async () => {
    const { svc, get, fetchSpy } = compute([vm({ managedBy: MANAGED_BY_VALUE })]);
    await expect(svc.recoverOwnershipTags(account, 'rg', 'box', { spotOrg: NONCE }, undefined as never, A)).rejects.toBeInstanceOf(LedgerTokenRequiredError);
    expect(get).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each([
    ['another organization wrote spotOrg since the first check (condition 4)', vm({ managedBy: MANAGED_BY_VALUE, spotOrg: THEIRS }), A, 4, 'other-owner'],
    ['the same on a LOWER-CASE alias spelling', vm({ managedBy: MANAGED_BY_VALUE, spotorg: THEIRS }), A, 4, 'other-owner'],
    ['another tool wrote managedBy on a case-B box (condition 4)', vm({ managedBy: 'terraform' }, { priority: undefined }), B, 4, 'other-owner'],
    ['a different machine now lives at the address (condition 2)', vm({ managedBy: MANAGED_BY_VALUE }, { vmId: 'inst-2' }), A, 2, 'machine-replaced'],
    ['the live read carries no instance id (condition 2)', vm({ managedBy: MANAGED_BY_VALUE }, { vmId: undefined }), A, 2, 'instance-unreadable'],
    ['the VM left the account\'s resource-group scope (condition 5)', vm({ managedBy: MANAGED_BY_VALUE }), { ...A, scopeRg: 'elsewhere' }, 5, 'out-of-scope'],
    ['the machine\'s kind no longer matches the record (condition 6)', vm({ managedBy: MANAGED_BY_VALUE }, { priority: undefined }), A, 6, 'kind-mismatch'],
    ['the shape moved: the box already reads as ours (condition 7)', vm({ managedBy: MANAGED_BY_VALUE, spotOrg: NONCE }), A, 7, 'shape-unsupported'],
    ['a stray spelling of spotOrg appeared (condition 7)', vm({ managedBy: MANAGED_BY_VALUE, SpotOrg: '' }), A, 7, 'stray-spelling'],
    ['a case-B box that turned out spot (condition 6: the record says on-demand)', vm({}), B, 6, 'kind-mismatch'],
  ])('%s → refused under the lock with its condition; no intent is recorded and nothing is sent', async (_n, read, expect_, condition, reason) => {
    const { reg, token } = ledger();
    const { svc, fetchSpy, getManagementToken } = compute([read as Record<string, unknown>]);
    const patch = recoveryPatch(expect_.kind, NONCE);
    const err = await svc.recoverOwnershipTags(account, 'rg', 'box', patch, token, expect_ as RecoveryExpect).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RecoveryRefusedBeforeWriteError);
    expect(err).toBeInstanceOf(ClaimRefusedBeforeWriteError); // the failure policy reads the LEDGER: no entry exists, so the `failed` edge is open
    expect((err as RecoveryRefusedBeforeWriteError).refusal).toEqual({ condition, reason });
    expect(reg.steps).toHaveLength(0); // no intent: a write that never started has no ledger entry
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(getManagementToken).not.toHaveBeenCalled(); // not even the bearer token was fetched
  });

  it('the check and the write are one critical section: the read is taken only AFTER a holder of the per-VM mutex lets go', async () => {
    const { token } = ledger();
    const { svc, get } = compute([vm({ managedBy: MANAGED_BY_VALUE }), vm({ managedBy: MANAGED_BY_VALUE, spotOrg: NONCE })]);
    let release!: () => void;
    const held = (svc as unknown as { tagMutex: { run: <T>(k: string, f: () => Promise<T>) => Promise<T> } }).tagMutex
      .run('s1/rg/box', () => new Promise<void>((r) => { release = r; }));
    const recovering = svc.recoverOwnershipTags(account, 'rg', 'box', { spotOrg: NONCE }, token, A);
    await new Promise((r) => setTimeout(r, 20));
    expect(get).not.toHaveBeenCalled(); // queued behind the other writer
    release();
    await held;
    await recovering;
    expect(get).toHaveBeenCalledTimes(2); // the fresh read, then the post-write verification
  });

  it('exceeding Azure\'s 50-tag limit is refused BEFORE anything is recorded', async () => {
    const { reg, token } = ledger();
    const many = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`t${i}`, 'x']));
    const { svc, fetchSpy } = compute([vm({ ...many, managedBy: MANAGED_BY_VALUE })]);
    await expect(svc.recoverOwnershipTags(account, 'rg', 'box', { spotOrg: NONCE }, token, A)).rejects.toBeInstanceOf(ClaimRefusedBeforeWriteError);
    expect(reg.steps).toHaveLength(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('recoverOwnershipTags — the answer and the verification', () => {
  it('a landed write whose verification read does NOT show the claim stays `landed` (not verified) and is refused', async () => {
    const { reg, token } = ledger();
    const { svc } = compute([vm({ managedBy: MANAGED_BY_VALUE }), vm({ managedBy: MANAGED_BY_VALUE, spotOrg: THEIRS })]); // someone else won
    await expect(svc.recoverOwnershipTags(account, 'rg', 'box', { spotOrg: NONCE }, token, A)).rejects.toBeInstanceOf(SafeAzureError);
    expect(reg.entries()[0].state).toBe('landed');
  });

  it('an ANSWERED refusal (403) is `rejected` and the attempt may go on; a 500 is `unknown` and ENDS the attempt', async () => {
    const rejected = ledger();
    const r = compute([vm({ managedBy: MANAGED_BY_VALUE })], { ok: false, status: 403 });
    const err = await r.svc.recoverOwnershipTags(account, 'rg', 'box', { spotOrg: NONCE }, rejected.token, A).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OwnershipWriteAnswerError);
    expect((err as OwnershipWriteAnswerError).answer).toMatchObject({ state: 'rejected', status: 403 });
    expect(rejected.reg.entries()[0].state).toBe('rejected');
    expect(rejected.reg.doc.op.attempt).toBe('att-1');

    const unknown = ledger();
    const u = compute([vm({ managedBy: MANAGED_BY_VALUE })], { ok: false, status: 503 });
    const err2 = await u.svc.recoverOwnershipTags(account, 'rg', 'box', { spotOrg: NONCE }, unknown.token, A).catch((e: unknown) => e);
    expect((err2 as OwnershipWriteAnswerError).answer).toMatchObject({ state: 'unknown' });
    expect(unknown.reg.entries()[0].state).toBe('unknown');
    expect(unknown.reg.doc.op.attempt).toBe('none');
  });

  it('AC9: with ALLOW_LIVE_TAG_WRITES off the second check still runs but ZERO bytes are sent and NO intent is recorded', async () => {
    delete process.env.ALLOW_LIVE_TAG_WRITES;
    const { reg, token } = ledger();
    const { svc, fetchSpy, get } = compute([vm({ managedBy: MANAGED_BY_VALUE })]);
    await expect(svc.recoverOwnershipTags(account, 'rg', 'box', { spotOrg: NONCE }, token, A)).rejects.toBeInstanceOf(LiveTagWriteGatedError);
    expect(get).toHaveBeenCalledTimes(1); // the check ran
    expect(fetchSpy).not.toHaveBeenCalled(); // the gate is immediately before the send…
    expect(reg.steps).toHaveLength(0); // …and before the ledger records an intent
  });

  it.each(['false', '1', 'TRUE', ''])('AC9: the exact string "true" is the only switch — %p keeps the gate shut', async (v) => {
    process.env.ALLOW_LIVE_TAG_WRITES = v;
    const { token } = ledger();
    const { svc, fetchSpy } = compute([vm({ managedBy: MANAGED_BY_VALUE })]);
    await expect(svc.recoverOwnershipTags(account, 'rg', 'box', { spotOrg: NONCE }, token, A)).rejects.toBeInstanceOf(LiveTagWriteGatedError);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
