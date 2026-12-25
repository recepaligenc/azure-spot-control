import { BadRequestException, ConflictException, HttpException, RequestTimeoutException } from '@nestjs/common';
import { azureOperationError } from '../../azure/azure-error';
import { MtVmsService } from './mt-vms.service';
import { CreateTimeoutError } from './mt-vm-provisioner';
import { hasNoAttemptMarker } from '../mt-box-templates/attempt-marker';
import type { OrgContext } from '../org.service';

/**
 * REQ-BOX-TEMPLATE — how `createServer` USES the create journal (design §3.2 + §5), with the journal's own answers scripted.
 * What the journal decides (replay, evidence, the hold and reference) is tested where it lives; this pins the wiring: when it is
 * asked, what it is told, and what the create does with the answer — for a journaled create AND for an id-less one, whose
 * behaviour must stay exactly today's.
 */
const ctx: OrgContext = { userId: 'u1', orgId: 'oeng', role: 'org-admin', subtreeIds: ['oeng'] };
const account = { _id: 'a1', orgId: 'oeng', subscriptionId: 'sub1', azureTenantId: 't1', source: 'sp-secret', spOrgNonce: 'n0123456789abcdef01234567', scopeRg: 'granted-rg' };
const RID = '3f2b8c1e-4d5a-4b6c-8d7e-000000000001';
const spec = { accountId: 'a1', name: 'devbox', region: 'eastus', size: 'Standard_D2as_v5', maxPrice: -1 };
const KEPT = '/subscriptions/sub1/resourceGroups/granted-rg/providers/Microsoft.Compute/disks/Kept-1';
const HOLD = { _id: 'h1', templateRef: null, purpose: 'create' };
const TPL_HOLD = { ...HOLD, templateRef: { templateId: 'tpl1', versionId: 'tv1' } };

function make(over: { provision?: jest.Mock; journey?: Record<string, jest.Mock> | null; existingByName?: unknown; reserve?: jest.Mock } = {}) {
  const repo = {
    findByName: jest.fn(async () => over.existingByName ?? null),
    get: jest.fn(async (_c: unknown, id: string) => ({
      _id: id, azureId: 'az', name: 'devbox', region: 'eastus', size: 'Standard_D2as_v5', priority: 'spot',
      powerState: 'starting', desiredState: 'running', project: null, maxPrice: -1,
    })),
    remove: jest.fn(async () => true),
    markProvisioned: jest.fn(async () => undefined),
    markCreateTimedOut: jest.fn(async () => undefined),
  };
  const accounts = { get: jest.fn(async () => account), stampCapability: jest.fn(async () => undefined) };
  const stored: { pending?: Record<string, unknown> } = {};
  const entitlement = {
    finishServerAdmission: jest.fn(),
    reserveServerSlot: over.reserve ?? jest.fn(async (_o: string, doc: Record<string, unknown>) => { stored.pending = doc; }),
  };
  const auditRepo = { append: jest.fn(async () => ({})) };
  const provisioner = { provision: over.provision ?? jest.fn(async () => 'az') };
  const journey = over.journey === null ? undefined : {
    replay: jest.fn(async () => null),
    checkTemplate: jest.fn(async () => undefined),
    acquireDiskHold: jest.fn(async () => HOLD),
    markSubmitted: jest.fn(async () => undefined),
    abandonUnreserved: jest.fn(async () => undefined),
    abandonPreflight: jest.fn(async () => undefined),
    progressPort: jest.fn(() => ({ port: true })),
    newProgress: jest.fn((m: unknown) => ({ requested: m, intended: [], verified: [], operations: [] })),
    settleCreated: jest.fn(async () => ({ complete: true })),
    settleFailure: jest.fn(async () => ({ state: 'failed-safely', closeAdmission: true })),
    reapedRows: jest.fn(async () => []),
    ...over.journey,
  };
  const keptDisks = { assertUsableForNewBox: jest.fn(async () => ({ instanceId: 'inst-1' })) };
  const svc = new MtVmsService(
    repo as never, accounts as never, entitlement as never, auditRepo as never, provisioner as never,
    undefined, undefined, undefined, undefined, undefined, undefined, keptDisks as never, undefined, journey as never,
  );
  return { svc, repo, entitlement, provisioner, stored, auditRepo, journey: journey as Record<string, jest.Mock>, keptDisks };
}

const refusal = async (p: Promise<unknown>): Promise<HttpException> => {
  const e = await p.then(() => null, (x: unknown) => x);
  if (!(e instanceof HttpException)) throw new Error(`expected an HttpException, got ${String(e)}`);
  return e;
};

describe('createServer + the create journal — an id-less create is exactly today\'s', () => {
  it('never asks the journal, writes none of its fields on the reservation, and calls the provisioner without a progress port', async () => {
    const { svc, journey, stored, provisioner } = make();
    await svc.createServer(ctx, spec as never);
    for (const fn of Object.values(journey)) expect(fn).not.toHaveBeenCalled();
    expect(stored.pending).not.toHaveProperty('createRequestId');
    expect(stored.pending).not.toHaveProperty('createProgress');
    expect(provisioner.provision.mock.calls[0]).toHaveLength(5); // ctx, account, spec, id, onIdentity — and no sixth argument
  });

  it('a pre-reservation refusal carries NO attempt marker (there is no journal to end)', async () => {
    const { svc } = make({ existingByName: { name: 'devbox' } });
    const e = await refusal(svc.createServer(ctx, spec as never));
    expect(e).toBeInstanceOf(ConflictException);
    expect(hasNoAttemptMarker(e)).toBe(false);
  });

  it('a failed provision removes the row and closes the admission only for a preflight 400 — as before', async () => {
    const { svc, repo, entitlement } = make({ provision: jest.fn(async () => { throw new Error('boom'); }) });
    await expect(svc.createServer(ctx, spec as never)).rejects.toThrow('boom');
    expect(repo.remove).toHaveBeenCalledTimes(1);
    expect(entitlement.finishServerAdmission).not.toHaveBeenCalled();
    const bad = make({ provision: jest.fn(async () => { throw new BadRequestException('no scope'); }) });
    await expect(bad.svc.createServer(ctx, spec as never)).rejects.toThrow('no scope');
    expect(bad.entitlement.finishServerAdmission).toHaveBeenCalledWith('oeng', expect.any(String), 'definitely-not-created');
  });

  it('a request id is ignored when no journal is wired (a hand-built service), never half-applied', async () => {
    const { svc, stored } = make({ journey: null });
    await svc.createServer(ctx, { ...spec, requestId: RID } as never);
    expect(stored.pending).not.toHaveProperty('createRequestId');
  });
});

describe('createServer + the create journal — a journaled create', () => {
  const jspec = { ...spec, requestId: RID };

  it('asks the journal for a replay FIRST (before the name gate, the account and every validation)', async () => {
    const { svc, journey, repo, repo: { findByName } } = make();
    await svc.createServer(ctx, jspec as never);
    expect(journey.replay).toHaveBeenCalledWith(ctx, RID, expect.stringMatching(/^[0-9a-f]{64}$/));
    expect(journey.replay.mock.invocationCallOrder[0]).toBeLessThan(findByName.mock.invocationCallOrder[0]);
    expect(repo.get).toHaveBeenCalled();
  });

  it('a finished earlier attempt answers the SAME box with deduplicated:true — nothing is reserved or provisioned', async () => {
    const { svc, journey, entitlement, provisioner, repo } = make();
    journey.replay.mockResolvedValue({ deduplicated: true, boxId: 'v-first' });
    const out = await svc.createServer(ctx, jspec as never);
    expect(out).toMatchObject({ id: 'v-first', deduplicated: true });
    expect(repo.get).toHaveBeenCalledWith(ctx, 'v-first');
    expect(entitlement.reserveServerSlot).not.toHaveBeenCalled();
    expect(provisioner.provision).not.toHaveBeenCalled();
  });

  it('a replay rejection (in progress, reused id, deleted…) goes out UNMARKED: an attempt exists, so the journal stays open', async () => {
    const { svc, journey, entitlement } = make();
    journey.replay.mockRejectedValue(new ConflictException({ code: 'CREATE_IN_PROGRESS' }));
    const e = await refusal(svc.createServer(ctx, jspec as never));
    expect(e.getResponse()).toMatchObject({ code: 'CREATE_IN_PROGRESS' });
    expect(hasNoAttemptMarker(e)).toBe(false);
    expect(entitlement.reserveServerSlot).not.toHaveBeenCalled();
  });

  it('the replay identity is the request WITHOUT its id: key order and absent fields do not change it', async () => {
    const a = make(); const b = make();
    await a.svc.createServer(ctx, { requestId: RID, ...spec } as never);
    await b.svc.createServer(ctx, { size: spec.size, region: spec.region, maxPrice: -1, name: 'devbox', accountId: 'a1', requestId: RID, publicIp: undefined } as never);
    expect(a.journey.replay.mock.calls[0][2]).toBe(b.journey.replay.mock.calls[0][2]);
    const c = make();
    await c.svc.createServer(ctx, { ...jspec, region: 'westus2' } as never).catch(() => undefined);
    expect(c.journey.replay.mock.calls[0][2]).not.toBe(a.journey.replay.mock.calls[0][2]);
  });

  it('a refusal BEFORE the reservation carries attempt:none — name taken, bad account — and a replay answer does not', async () => {
    const taken = make({ existingByName: { name: 'devbox' } });
    expect(hasNoAttemptMarker(await refusal(taken.svc.createServer(ctx, jspec as never)))).toBe(true);
    expect(taken.entitlement.reserveServerSlot).not.toHaveBeenCalled();
    const noAccount = make();
    noAccount.svc['accounts'].get = jest.fn(async () => null) as never;
    const e = await refusal(noAccount.svc.createServer(ctx, jspec as never));
    expect(e.getStatus()).toBe(400); // the marker lifts the same status and body into a plain HttpException
    expect(hasNoAttemptMarker(e)).toBe(true);
  });

  it('"no attempt exists" is re-checked at the moment it is claimed: a concurrent submit of THIS id that appeared meanwhile gets the replay answer, unmarked', async () => {
    // the look at the top found nothing; by the time the name gate refuses, the other submit's row (same id) exists
    const { svc, journey } = make({ existingByName: { name: 'devbox' } });
    journey.replay.mockResolvedValueOnce(null).mockRejectedValueOnce(new ConflictException({ code: 'CREATE_IN_PROGRESS' }));
    const e = await refusal(svc.createServer(ctx, jspec as never));
    expect(e.getResponse()).toMatchObject({ code: 'CREATE_IN_PROGRESS' });
    expect(hasNoAttemptMarker(e)).toBe(false);
    // …and when the other submit already FINISHED, the caller gets its box (200-style dedupe), not a name conflict
    const done = make({ existingByName: { name: 'devbox' } });
    done.journey.replay.mockResolvedValueOnce(null).mockResolvedValueOnce({ deduplicated: true, boxId: 'v-winner' });
    await expect(done.svc.createServer(ctx, jspec as never)).resolves.toMatchObject({ id: 'v-winner', deduplicated: true });
  });

  it('a 402 from the reservation itself carries attempt:none (no row exists), and a held kept-disk is released with it', async () => {
    const reserve = jest.fn(async () => { throw new HttpException({ code: 'PLAN_LIMIT' }, 402); });
    process.env.IDLEZERO_ALLOW_LIVE_CREATE = '1'; process.env.ALLOW_LIVE_VM_CREATE = 'true';
    try {
      const { svc, journey } = make({ reserve });
      const e = await refusal(svc.createServer(ctx, { ...jspec, existingDataDiskId: KEPT, provisionMode: 'live', sshPublicKey: undefined } as never));
      expect(e.getStatus()).toBe(402);
      expect(hasNoAttemptMarker(e)).toBe(true);
      expect(journey.acquireDiskHold).toHaveBeenCalledTimes(1);
      expect(journey.abandonUnreserved).toHaveBeenCalledWith(ctx, HOLD);
    } finally { delete process.env.IDLEZERO_ALLOW_LIVE_CREATE; delete process.env.ALLOW_LIVE_VM_CREATE; }
  });

  it('writes the request id, the hash, the manifest and the template on the reservation ITSELF (before any Azure write)', async () => {
    const { svc, stored, provisioner } = make();
    await svc.createServer(ctx, { ...jspec, publicIp: false, dataDiskGb: 64, osDiskGb: 100, fromTemplate: { templateId: 'tpl1', versionId: 'tv1' } } as never);
    expect(stored.pending).toMatchObject({
      createRequestId: RID, payloadHash: expect.stringMatching(/^[0-9a-f]{64}$/), fromTemplate: { templateId: 'tpl1', versionId: 'tv1' },
      createProgress: {
        requested: { publicIp: false, dataDisk: { kind: 'new', sizeGb: 64, sku: 'Premium_LRS' }, osDiskGb: 100, schedule: null, size: 'Standard_D2as_v5', region: 'eastus' },
        intended: [], verified: [], operations: [],
      },
    });
    expect(provisioner.provision.mock.calls[0][5]).toEqual({ port: true }); // the provisioner journals through the port
  });

  it('a create from a template without a request id is refused 400 with no attempt marker (there is nothing to mark)', async () => {
    const { svc, entitlement } = make();
    const e = await refusal(svc.createServer(ctx, { ...spec, fromTemplate: { templateId: 'tpl1', versionId: 'tv1' } } as never));
    expect(e).toBeInstanceOf(BadRequestException);
    expect(hasNoAttemptMarker(e)).toBe(false);
    expect(entitlement.reserveServerSlot).not.toHaveBeenCalled();
  });

  it('a duplicate key on the REQUEST ID is a replay of the winner, not a name conflict; on the name alone it is the name 409', async () => {
    const dup = Object.assign(new Error('E11000 duplicate key error ... index: one_row_per_create_request_id dup key'), { code: 11000 });
    const winner = make({ reserve: jest.fn(async () => { throw dup; }) });
    winner.journey.replay.mockResolvedValueOnce(null).mockRejectedValueOnce(new ConflictException({ code: 'CREATE_IN_PROGRESS' }));
    const e = await refusal(winner.svc.createServer(ctx, jspec as never));
    expect(e.getResponse()).toMatchObject({ code: 'CREATE_IN_PROGRESS' });
    expect(hasNoAttemptMarker(e)).toBe(false);
    const nameOnly = make({ reserve: jest.fn(async () => { throw Object.assign(new Error('E11000 index: name_lock'), { code: 11000 }); }) });
    const e2 = await refusal(nameOnly.svc.createServer(ctx, jspec as never));
    expect(e2.getStatus()).toBe(409);
    expect(hasNoAttemptMarker(e2)).toBe(true); // no row carries our id: this one is a rejection before any attempt
  });

  it('a failure the journal PROVES harmless (failed-safely) removes nothing itself, closes the admission and rethrows the failure', async () => {
    const { svc, journey, repo, entitlement } = make({ provision: jest.fn(async () => { throw new BadRequestException('no scope'); }) });
    await expect(svc.createServer(ctx, jspec as never)).rejects.toThrow('no scope');
    expect(journey.settleFailure).toHaveBeenCalledWith(ctx, expect.objectContaining({ requestId: RID, accountId: 'a1', hold: null, error: expect.objectContaining({ status: 400 }) }));
    expect(repo.remove).not.toHaveBeenCalled(); // the journal removes the row together with writing the tombstone
    expect(entitlement.finishServerAdmission).toHaveBeenCalledWith('oeng', expect.any(String), 'definitely-not-created');
  });

  it('an UNPROVEN failure keeps the row (compensation-unresolved) and the admission, and answers the Azure step\'s own 502', async () => {
    const err = azureOperationError('create the VM', Object.assign(new Error('quota'), { statusCode: 409, code: 'QuotaExceeded' }));
    const { svc, journey, repo, entitlement } = make({ provision: jest.fn(async () => { throw err; }) });
    journey.settleFailure.mockResolvedValue({ state: 'compensation-unresolved', closeAdmission: false, leftovers: [{ kind: 'vm', id: 'x', name: 'devbox', status: 'unknown' }] });
    const e = await refusal(svc.createServer(ctx, jspec as never));
    expect(e.getStatus()).toBe(502);
    expect(e.getResponse()).toMatchObject({ code: expect.stringMatching(/^azure-/), step: 'create the VM' });
    expect(hasNoAttemptMarker(e)).toBe(false);
    expect(repo.remove).not.toHaveBeenCalled();
    expect(entitlement.finishServerAdmission).not.toHaveBeenCalled();
  });

  it('if settling the failure itself breaks, the ORIGINAL failure is what the caller sees and the row is left for the reaper', async () => {
    const { svc, journey, repo } = make({ provision: jest.fn(async () => { throw new Error('boom'); }) });
    journey.settleFailure.mockRejectedValue(new Error('mongo down'));
    await expect(svc.createServer(ctx, jspec as never)).rejects.toThrow('boom');
    expect(repo.remove).not.toHaveBeenCalled();
  });

  it('a TIMEOUT keeps the reservation (408): marked, nothing settled, the hold and the reference untouched', async () => {
    const { svc, journey, repo } = make({ provision: jest.fn(async () => { throw new CreateTimeoutError(); }) });
    await expect(svc.createServer(ctx, jspec as never)).rejects.toBeInstanceOf(RequestTimeoutException);
    expect(repo.markCreateTimedOut).toHaveBeenCalledTimes(1);
    expect(journey.settleFailure).not.toHaveBeenCalled();
    expect(journey.abandonUnreserved).not.toHaveBeenCalled();
    expect(journey.abandonPreflight).not.toHaveBeenCalled();
  });

  it('success settles the journal with what the create made (live flag, template, hold); a failure to settle never fails the create', async () => {
    const { svc, journey } = make();
    await svc.createServer(ctx, { ...jspec, fromTemplate: { templateId: 'tpl1', versionId: 'tv1' } } as never);
    expect(journey.settleCreated).toHaveBeenCalledWith(ctx, expect.objectContaining({
      requestId: RID, fromTemplate: { templateId: 'tpl1', versionId: 'tv1' }, hold: null, live: false, boxName: 'devbox',
    }));
    const broken = make();
    broken.journey.settleCreated.mockRejectedValue(new Error('mongo down'));
    await expect(broken.svc.createServer(ctx, jspec as never)).resolves.toMatchObject({ name: 'devbox' });
  });
});

describe('createServer + the create journal — a kept disk', () => {
  const live = { requestId: RID, existingDataDiskId: KEPT, provisionMode: 'live' as const, sshPublicKey: undefined };
  beforeAll(() => { process.env.IDLEZERO_ALLOW_LIVE_CREATE = '1'; process.env.ALLOW_LIVE_VM_CREATE = 'true'; });
  afterAll(() => { delete process.env.IDLEZERO_ALLOW_LIVE_CREATE; delete process.env.ALLOW_LIVE_VM_CREATE; });

  it('checks the template and the disk\'s identity BEFORE the hold, and takes the hold BEFORE the reservation', async () => {
    const { svc, journey, entitlement } = make();
    await svc.createServer(ctx, { ...spec, ...live, fromTemplate: { templateId: 'tpl1', versionId: 'tv1' } } as never);
    expect(journey.checkTemplate).toHaveBeenCalledWith(ctx, { templateId: 'tpl1', versionId: 'tv1' }, { diskId: KEPT, instanceId: 'inst-1' });
    expect(journey.acquireDiskHold).toHaveBeenCalledWith(ctx, expect.objectContaining({
      diskId: KEPT, instanceId: 'inst-1', accountId: 'a1', holder: expect.stringMatching(/^v/), from: { templateId: 'tpl1', versionId: 'tv1' },
      targetVm: '/subscriptions/sub1/resourceGroups/granted-rg/providers/Microsoft.Compute/virtualMachines/devbox',
    }));
    expect(journey.checkTemplate.mock.invocationCallOrder[0]).toBeLessThan(journey.acquireDiskHold.mock.invocationCallOrder[0]);
    expect(journey.acquireDiskHold.mock.invocationCallOrder[0]).toBeLessThan(entitlement.reserveServerSlot.mock.invocationCallOrder[0]);
  });

  it('a refused template check (DISK_REPLACED, consumed…) stops everything: no hold, no reservation, attempt:none', async () => {
    const { svc, journey, entitlement } = make();
    journey.checkTemplate.mockRejectedValue(new ConflictException({ code: 'DISK_REPLACED' }));
    const e = await refusal(svc.createServer(ctx, { ...spec, ...live, fromTemplate: { templateId: 'tpl1', versionId: 'tv1' } } as never));
    expect(e.getResponse()).toMatchObject({ code: 'DISK_REPLACED', attempt: 'none' });
    expect(journey.acquireDiskHold).not.toHaveBeenCalled();
    expect(entitlement.reserveServerSlot).not.toHaveBeenCalled();
  });

  it('DISK_HELD at submit answers attempt:none — the hold was refused before any reservation was made', async () => {
    const { svc, journey, entitlement } = make();
    journey.acquireDiskHold.mockRejectedValue(new ConflictException({ code: 'DISK_HELD', purpose: 'attach' }));
    const e = await refusal(svc.createServer(ctx, { ...spec, ...live } as never));
    expect(e.getResponse()).toMatchObject({ code: 'DISK_HELD', purpose: 'attach', attempt: 'none' });
    expect(entitlement.reserveServerSlot).not.toHaveBeenCalled();
  });

  it('the hold is marked SUBMITTED before the provisioner starts (a hold never submitted would be read as "nothing was sent")', async () => {
    const { svc, journey, provisioner } = make();
    await svc.createServer(ctx, { ...spec, ...live } as never);
    expect(journey.markSubmitted).toHaveBeenCalledWith(ctx, HOLD);
    expect(journey.markSubmitted.mock.invocationCallOrder[0]).toBeLessThan(provisioner.provision.mock.invocationCallOrder[0]);
    const none = make();
    await none.svc.createServer(ctx, spec as never);
    expect(none.journey.markSubmitted).not.toHaveBeenCalled(); // no kept disk, no hold
  });

  it('the hold id rides on the reservation row, so the reaper and the hand-over know which hold is this create\'s', async () => {
    const { svc, stored } = make();
    await svc.createServer(ctx, { ...spec, ...live } as never);
    expect(stored.pending).toMatchObject({ createHoldId: 'h1', createProgress: { requested: { dataDisk: { kind: 'kept', diskId: KEPT.toLowerCase(), instanceId: 'inst-1' } } } });
  });

  it('success settles the hold through the journal; a proven failure returns it (failed-safely) — the create does not touch holds itself', async () => {
    const ok = make();
    await ok.svc.createServer(ctx, { ...spec, ...live } as never);
    expect(ok.journey.settleCreated).toHaveBeenCalledWith(ctx, expect.objectContaining({ hold: HOLD, live: true }));
    const bad = make({ provision: jest.fn(async () => { throw new BadRequestException('preflight'); }) });
    await expect(bad.svc.createServer(ctx, { ...spec, ...live } as never)).rejects.toThrow('preflight');
    expect(bad.journey.settleFailure).toHaveBeenCalledWith(ctx, expect.objectContaining({ hold: HOLD }));
  });

  it('an id-less create that re-attaches a kept disk still HOLDS it; a preflight 400 returns the hold, any other failure keeps it', async () => {
    const pre = make({ provision: jest.fn(async () => { throw new BadRequestException('no scope'); }) });
    await expect(pre.svc.createServer(ctx, { ...spec, existingDataDiskId: KEPT, provisionMode: 'live' } as never)).rejects.toThrow('no scope');
    expect(pre.journey.acquireDiskHold).toHaveBeenCalledWith(ctx, expect.objectContaining({ from: null }));
    expect(pre.journey.abandonPreflight).toHaveBeenCalledWith(ctx, HOLD);
    expect(pre.journey.settleFailure).not.toHaveBeenCalled(); // no request id ⇒ no attempt journal
    const other = make({ provision: jest.fn(async () => { throw new Error('boom'); }) });
    await expect(other.svc.createServer(ctx, { ...spec, existingDataDiskId: KEPT, provisionMode: 'live' } as never)).rejects.toThrow('boom');
    expect(other.journey.abandonPreflight).not.toHaveBeenCalled(); // may have reached Azure: the sweeper settles it by a read
  });

  it('a template start\'s reference follows the hold: the template hold is the one that was acquired', async () => {
    const { svc, journey } = make();
    journey.acquireDiskHold.mockResolvedValue(TPL_HOLD);
    await svc.createServer(ctx, { ...spec, ...live, fromTemplate: { templateId: 'tpl1', versionId: 'tv1' } } as never);
    expect(journey.settleCreated).toHaveBeenCalledWith(ctx, expect.objectContaining({ hold: TPL_HOLD }));
  });
});
