/**
 * REQ-BOX-TEMPLATE (design §3.2 "Kept-disk reservation"): the standalone kept-disk delete and attach HOLD the disk instance for
 * the length of their Azure write, so a template start (or the other of the two) gets 409 DISK_HELD instead of racing it.
 *
 * The hold's own rules (one holder per instance, the fence, the sweeper's read-back) are tested where they live
 * (`kept-disk-reservation.*`); this pins the WIRING in `KeptDisksService`: when the hold is taken (after the checks, before any
 * Azure write), when it is released (only on a SETTLED outcome) and when it is deliberately left for the sweeper.
 */
import { BadRequestException, ConflictException, HttpException } from '@nestjs/common';
import { MANAGED_BY_VALUE, TAG } from '../../azure/vm-tags';
import { AzureOperationError } from '../../azure/azure-error';
import type { OrgContext } from '../org.service';
import { KeptDisksService } from './kept-disks.service';

const ctx = { orgId: 'o1', userId: 'u1', role: 'org-admin' } as OrgContext;
const NONCE = 'naaaaaaaaaaaaaaaaaaaaaaaa';
const RG = 'spot-rg';
const SUB = 'sub-1';
const diskId = (name: string) => `/subscriptions/${SUB}/resourceGroups/${RG}/providers/Microsoft.Compute/disks/${name}`;
const ACCT = { _id: 'a1', name: 'Azure one', subscriptionId: SUB, scopeRg: RG, spOrgNonce: NONCE };
const appTags = { [TAG.managedBy]: MANAGED_BY_VALUE, [TAG.spotOrg]: NONCE, [TAG.spotCreatedBy]: NONCE };
const disk = (name: string, over: Record<string, unknown> = {}) => ({
  id: diskId(name), name, instanceId: `uid-${name}`, tags: appTags, provisioningState: 'Succeeded', attachedTo: null,
  diskState: 'Unattached', sizeGiB: 32, sku: 'Premium_LRS', location: 'westeurope', zones: [] as string[], ...over,
});
const BOX = { azureId: '/subscriptions/sub-1/resourceGroups/spot-rg/providers/Microsoft.Compute/virtualMachines/box', name: 'box', resourceGroup: RG };
const HOLD = { _id: 'h1', purpose: 'delete', instanceId: 'uid-box-data' };

function make(over: { del?: jest.Mock; attach?: jest.Mock; acquire?: jest.Mock; vm?: unknown; noReservation?: boolean; templates?: { markReferencesGoneForDisk: jest.Mock } } = {}) {
  const calls: string[] = [];
  const azure = {
    listDisksInGroup: jest.fn(async () => [disk('box-data')]),
    readResource: jest.fn(async () => disk('box-data')),
    readVm: jest.fn(async () => ('vm' in over ? over.vm : { location: 'westeurope', zones: [], dataDisks: [] })),
    deleteResource: over.del ?? jest.fn(async () => { calls.push('azure-delete'); }),
  };
  const ops = { keptFrom: jest.fn(async () => new Map()), accountKeptDisks: jest.fn(async () => false) };
  const rates = { getDiskMonthly: jest.fn(async () => ({ rate: 1, currency: 'USD' })) };
  const audit = { append: jest.fn(async () => ({})) };
  const disks = { attachExistingDisk: over.attach ?? jest.fn(async () => { calls.push('azure-attach'); }) };
  const accounts = { list: jest.fn(async () => [ACCT]) };
  const creds = { toAccountRef: jest.fn(async () => ({ subscriptionId: SUB })) };
  const reservation = over.noReservation ? undefined : {
    acquire: over.acquire ?? jest.fn(async () => { calls.push('acquire'); return HOLD; }),
    runFencedWrite: jest.fn(async (_c: unknown, _h: unknown, write: () => Promise<unknown>) => { calls.push('submitted'); return write(); }),
    release: jest.fn(async () => { calls.push('release'); }),
    heldBy: jest.fn(async () => [] as unknown[]),
  };
  const svc = new KeptDisksService(accounts as never, creds as never, azure as never, ops as never, rates as never, audit as never, disks as never, reservation as never, over.templates as never);
  return { svc, azure, disks, audit, reservation: reservation!, calls };
}

describe('KeptDisksService.list — the "held by" line', () => {
  it('shows who holds THIS instance of the disk (purpose + since), and ignores a hold on another instance at the same address', async () => {
    const h = make();
    h.reservation.heldBy.mockResolvedValue([
      { purpose: 'attach', since: new Date('2026-10-27T10:00:00Z'), instanceId: 'a-different-uid' },
      { purpose: 'create', since: new Date('2026-10-27T11:00:00Z'), instanceId: 'uid-box-data' },
    ]);
    const view = await h.svc.list(ctx);
    expect(view.disks[0].heldBy).toEqual({ purpose: 'create', since: '2026-10-27T11:00:00.000Z', operatorAction: null });
  });

  describe('heldBy.operatorAction — what the card may OFFER (design §3.2 (e)); "offered", not "will succeed"; no extra Azure read', () => {
    const ago = (ms: number) => new Date(Date.now() - ms);
    const held = (over: Record<string, unknown>) => ({ purpose: 'attach', since: ago(3_600_000), instanceId: 'uid-box-data', submittedAt: ago(3_600_000), operations: [], doNotReuse: false, ...over });
    const actionFor = async (hold: Record<string, unknown>, diskOver: Record<string, unknown> = {}) => {
      const h = make();
      h.azure.listDisksInGroup.mockResolvedValue([disk('box-data', diskOver)]);
      h.reservation.heldBy.mockResolvedValue([hold]);
      const before = h.azure.readResource.mock.calls.length;
      const view = await h.svc.list(ctx);
      expect(h.azure.readResource.mock.calls.length).toBe(before); // no per-disk Azure read for the offer
      return view.disks[0].heldBy?.operatorAction;
    };
    it('an unconfirmed attach / create hold past the abort window on an unattached disk → release', async () => {
      expect(await actionFor(held({}))).toBe('release');
      expect(await actionFor(held({ purpose: 'create' }))).toBe('release');
    });
    it('NOT offered: the window has not passed · never submitted · an operation was recorded · the disk reads Deleting → null', async () => {
      expect(await actionFor(held({ submittedAt: ago(5_000) }))).toBeNull();
      expect(await actionFor(held({ submittedAt: null }))).toBeNull();
      expect(await actionFor(held({ operations: [{ url: 'op://1', recordedAt: new Date() }] }))).toBeNull();
      expect(await actionFor(held({}), { provisioningState: 'Deleting' })).toBeNull();
    });
    it('a delete hold: confirm-gone only for one whose acceptance was not recorded (do-not-reuse); an ordinary in-flight delete offers nothing; release is never offered for a delete', async () => {
      expect(await actionFor(held({ purpose: 'delete', doNotReuse: true }))).toBe('confirm-gone');
      expect(await actionFor(held({ purpose: 'delete', doNotReuse: false }))).toBeNull();
    });
  });

  it('a disk nobody holds carries no heldBy', async () => {
    const h = make();
    expect((await h.svc.list(ctx)).disks[0].heldBy).toBeUndefined();
  });

  it('is unchanged without a reservation service (a hand-built service)', async () => {
    expect((await make({ noReservation: true }).svc.list(ctx)).disks[0]).not.toHaveProperty('heldBy');
  });
});

describe('KeptDisksService.delete — holds the disk for the length of the delete', () => {
  it('takes the hold only AFTER every check passed (a wrong typed name holds nothing and sends nothing)', async () => {
    const h = make();
    await expect(h.svc.delete(ctx, diskId('box-data'), 'wrong', 'uid-box-data')).rejects.toBeInstanceOf(BadRequestException);
    await expect(h.svc.delete(ctx, diskId('box-data'), 'box-data', 'another-uid')).rejects.toBeInstanceOf(ConflictException);
    expect(h.reservation.acquire).not.toHaveBeenCalled();
    expect(h.calls).toEqual([]);
  });

  it('acquire → submitted → the Azure delete → release; Azure\'s own terminal success settles it', async () => {
    const h = make();
    await expect(h.svc.delete(ctx, diskId('box-data'), 'box-data', 'uid-box-data')).resolves.toMatchObject({ state: 'deleted' });
    expect(h.calls).toEqual(['acquire', 'submitted', 'azure-delete', 'release']);
    expect(h.reservation.acquire).toHaveBeenCalledWith(ctx, expect.objectContaining({ purpose: 'delete', diskId: diskId('box-data'), instanceId: 'uid-box-data', accountId: 'a1', targetVm: null }));
  });

  it('a disk another operation holds answers 409 DISK_HELD and NOTHING is sent', async () => {
    const h = make({ acquire: jest.fn(async () => { throw new HttpException({ code: 'DISK_HELD', purpose: 'create' }, 409); }) });
    await expect(h.svc.delete(ctx, diskId('box-data'), 'box-data', 'uid-box-data')).rejects.toMatchObject({ status: 409 });
    expect(h.azure.deleteResource).not.toHaveBeenCalled();
    expect(h.reservation.release).not.toHaveBeenCalled();
  });

  it('Azure accepted the delete but the wait broke off (`accepted`): the hold STAYS until the disk reads gone', async () => {
    const poll = Object.assign(new AzureOperationError('delete the disk', 'network', 'poll broke', undefined, null), { phase: 'poll' });
    const h = make({ del: jest.fn(async () => { throw poll; }) });
    await expect(h.svc.delete(ctx, diskId('box-data'), 'box-data', 'uid-box-data')).resolves.toMatchObject({ state: 'accepted' });
    expect(h.reservation.release).not.toHaveBeenCalled();
  });

  it('Azure ANSWERED with a refusal (send phase + an HTTP status): the delete did not happen, the hold goes and the error stands', async () => {
    const refused = Object.assign(new AzureOperationError('delete the disk', 'forbidden', 'no permission', 403, 'AuthorizationFailed'), { phase: 'send' });
    const h = make({ del: jest.fn(async () => { throw refused; }) });
    await expect(h.svc.delete(ctx, diskId('box-data'), 'box-data', 'uid-box-data')).rejects.toBe(refused);
    expect(h.reservation.release).toHaveBeenCalledTimes(1);
  });

  it('a broken connection on the send proves NOTHING (the request may have arrived): the hold STAYS for the sweeper', async () => {
    const lost = Object.assign(new AzureOperationError('delete the disk', 'network', 'connection reset', undefined, null), { phase: 'send' });
    const h = make({ del: jest.fn(async () => { throw lost; }) });
    await expect(h.svc.delete(ctx, diskId('box-data'), 'box-data', 'uid-box-data')).rejects.toBe(lost);
    expect(h.reservation.release).not.toHaveBeenCalled();
  });

  it('an operation that RAN and ended unsuccessfully (terminal) did not delete the disk: the hold goes', async () => {
    const failed = Object.assign(new AzureOperationError('delete the disk', 'unknown', 'failed', undefined, 'Conflict'), { phase: 'terminal' });
    const h = make({ del: jest.fn(async () => { throw failed; }) });
    await expect(h.svc.delete(ctx, diskId('box-data'), 'box-data', 'uid-box-data')).rejects.toBe(failed);
    expect(h.reservation.release).toHaveBeenCalledTimes(1);
  });

  it('without a reservation service the delete runs exactly as before', async () => {
    const h = make({ noReservation: true });
    await expect(h.svc.delete(ctx, diskId('box-data'), 'box-data', 'uid-box-data')).resolves.toMatchObject({ state: 'deleted' });
    expect(h.calls).toEqual(['azure-delete']);
  });

  it('a disk Azure reports no instance id for cannot be held safely: the delete is refused before anything is sent', async () => {
    const h = make();
    h.azure.readResource.mockResolvedValue(disk('box-data', { instanceId: null }));
    await expect(h.svc.delete(ctx, diskId('box-data'), 'box-data', 'uid-box-data')).rejects.toBeInstanceOf(ConflictException);
    expect(h.azure.deleteResource).not.toHaveBeenCalled();
  });
});

describe('KeptDisksService.attachToBox — holds the disk until the attach is read back', () => {
  const attach = (h: ReturnType<typeof make>) => h.svc.attachToBox(ctx, ACCT as never, { subscriptionId: SUB } as never, BOX, diskId('box-data'));

  it('acquire (naming the target VM) → submitted → the attach → release → audit', async () => {
    const h = make();
    await attach(h);
    expect(h.calls).toEqual(['acquire', 'submitted', 'azure-attach', 'release']);
    expect(h.reservation.acquire).toHaveBeenCalledWith(ctx, expect.objectContaining({ purpose: 'attach', targetVm: BOX.azureId }));
    expect(h.audit.append).toHaveBeenCalledWith(ctx, expect.objectContaining({ action: 'disk-attached-existing' }));
  });

  it('is not held until the checks pass: a disk that is not a kept disk holds nothing', async () => {
    const h = make();
    h.azure.readResource.mockResolvedValue(disk('box-data', { attachedTo: '/x/vm', diskState: 'Attached' }));
    await expect(attach(h)).rejects.toBeInstanceOf(ConflictException);
    expect(h.reservation.acquire).not.toHaveBeenCalled();
  });

  it('a disk held by a template start answers 409 DISK_HELD and nothing is attached', async () => {
    const h = make({ acquire: jest.fn(async () => { throw new HttpException({ code: 'DISK_HELD', purpose: 'create' }, 409); }) });
    await expect(attach(h)).rejects.toMatchObject({ status: 409 });
    expect(h.disks.attachExistingDisk).not.toHaveBeenCalled();
  });

  it('an error whose read-back shows the disk ATTACHED is settled by that read: the hold goes and the attach is reported as done', async () => {
    const h = make({ attach: jest.fn(async () => { throw new Error('poll lost'); }), vm: { location: 'westeurope', zones: [], dataDisks: [{ id: diskId('Box-Data') }] } });
    await expect(attach(h)).resolves.toBeUndefined();
    expect(h.reservation.release).toHaveBeenCalledTimes(1);
    expect(h.audit.append).toHaveBeenCalledWith(ctx, expect.objectContaining({ action: 'disk-attached-existing' }));
  });

  it('an error whose read-back does NOT show the disk leaves the hold in place (the request may still land) and rethrows', async () => {
    const boom = new Error('connection reset');
    const h = make({ attach: jest.fn(async () => { throw boom; }) });
    await expect(attach(h)).rejects.toBe(boom);
    expect(h.reservation.release).not.toHaveBeenCalled();
    expect(h.audit.append).not.toHaveBeenCalled();
  });

  it('an unreadable VM after an error is NOT read as "attached": the hold stays', async () => {
    const boom = new Error('connection reset');
    const h = make({ attach: jest.fn(async () => { throw boom; }) });
    h.azure.readVm.mockResolvedValueOnce({ location: 'westeurope', zones: [], dataDisks: [] }).mockRejectedValue(new Error('unreachable'));
    await expect(attach(h)).rejects.toBe(boom);
    expect(h.reservation.release).not.toHaveBeenCalled();
  });
});

describe('KeptDisksService.delete — a template reference to the deleted disk reads `gone` (REQ-BOX-TEMPLATE T8 / R06)', () => {
  const templatesFake = (impl?: () => Promise<number>) => ({ markReferencesGoneForDisk: jest.fn(impl ?? (async () => 1)) });

  it('after Azure CONFIRMED the delete (and the hold went): the references to THIS disk instance (id lower-cased + instance id) are marked gone, in the caller\'s org', async () => {
    const templates = templatesFake();
    const h = make({ templates });
    h.reservation.release.mockImplementation(async () => { h.calls.push('release'); });
    templates.markReferencesGoneForDisk.mockImplementation(async () => { h.calls.push('mark-gone'); return 1; });
    await expect(h.svc.delete(ctx, diskId('box-data'), 'box-data', 'uid-box-data')).resolves.toMatchObject({ state: 'deleted' });
    expect(templates.markReferencesGoneForDisk).toHaveBeenCalledTimes(1);
    expect(templates.markReferencesGoneForDisk).toHaveBeenCalledWith(ctx, diskId('box-data').toLowerCase(), 'uid-box-data');
    expect(h.calls).toEqual(['acquire', 'submitted', 'azure-delete', 'release', 'mark-gone']); // never before the delete is confirmed
  });

  it('NOT marked when the delete is only `accepted` (not confirmed), when Azure refuses it, or when a check refuses it before anything is sent', async () => {
    const poll = Object.assign(new AzureOperationError('delete the disk', 'network', 'poll broke', undefined, null), { phase: 'poll' });
    const refused = Object.assign(new AzureOperationError('delete the disk', 'forbidden', 'no permission', 403, 'AuthorizationFailed'), { phase: 'send' });
    const a = templatesFake();
    await make({ templates: a, del: jest.fn(async () => { throw poll; }) }).svc.delete(ctx, diskId('box-data'), 'box-data', 'uid-box-data');
    const r = templatesFake();
    await expect(make({ templates: r, del: jest.fn(async () => { throw refused; }) }).svc.delete(ctx, diskId('box-data'), 'box-data', 'uid-box-data')).rejects.toBe(refused);
    const w = templatesFake();
    await expect(make({ templates: w }).svc.delete(ctx, diskId('box-data'), 'wrong', 'uid-box-data')).rejects.toBeInstanceOf(BadRequestException);
    await expect(make({ templates: w }).svc.delete(ctx, diskId('box-data'), 'box-data', 'another-uid')).rejects.toBeInstanceOf(ConflictException);
    for (const t of [a, r, w]) expect(t.markReferencesGoneForDisk).not.toHaveBeenCalled();
  });

  it('a failure while marking does not turn a FINISHED delete into an error (the disk is gone; Start again reads the disk live) — it is logged, not swallowed silently', async () => {
    const templates = templatesFake(async () => { throw new Error('mongo down'); });
    const h = make({ templates });
    const logged = jest.spyOn((h.svc as unknown as { log: { error: (m: string) => void } }).log, 'error').mockImplementation(() => undefined);
    await expect(h.svc.delete(ctx, diskId('box-data'), 'box-data', 'uid-box-data')).resolves.toMatchObject({ state: 'deleted' });
    expect(logged).toHaveBeenCalledWith(expect.stringContaining('could not be marked gone (mongo down)'));
  });

  it('is unchanged without the template repo (a hand-built service)', async () => {
    await expect(make().svc.delete(ctx, diskId('box-data'), 'box-data', 'uid-box-data')).resolves.toMatchObject({ state: 'deleted' });
  });
});
