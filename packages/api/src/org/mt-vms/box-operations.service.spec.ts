/**
 * BoxOperationsService (LIFE-1 Part 2 A3/A5/B1): the acceptance guards that need the live VM, and the eligibility of
 * Resume / Cancel / Acknowledge. The executor is a recording fake here; its own behaviour is box-delete.executor.spec.ts.
 */
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { MANAGED_BY_VALUE, TAG } from '../../azure/vm-tags';
import type { OrgContext } from '../org.service';
import type { BoxOpDoc, BoxOpStepDoc } from '../repos/box-operations.repo';
import { BoxActivityRegistry } from './box-activity-registry';
import { BoxOperationsService, createIdOf } from './box-operations.service';

const ctx = { orgId: 'o1', userId: 'u1' } as OrgContext;
const NONCE = 'naaaaaaaaaaaaaaaaaaaaaaaa';
const VM_ID = '/subscriptions/sub-1/resourceGroups/spot-rg/providers/Microsoft.Compute/virtualMachines/box';
const DATA_ID = '/subscriptions/sub-1/resourceGroups/spot-rg/providers/Microsoft.Compute/disks/box-data';
const ACCT = { _id: 'a1', subscriptionId: 'sub-1', scopeRg: null, spOrgNonce: NONCE };
const ACCOUNT_REF = { subscriptionId: 'sub-1' };
const VM = { _id: 'v-create-1', name: 'box', azureId: VM_ID, resourceGroup: 'spot-rg', accountId: 'a1', createdOsDiskId: 'os-uid' };
const boxTags = (createId = 'v-create-1') => ({ [TAG.managedBy]: MANAGED_BY_VALUE, [TAG.spotOrg]: NONCE, [TAG.spotCreateId]: createId });
const liveVm = (over: Record<string, unknown> = {}) => ({
  id: VM_ID, name: 'box', vmId: 'vm-guid-1', tags: boxTags(), provisioningState: 'Succeeded', osDisk: null,
  dataDisks: [] as Array<{ id: string }>, nics: [], ...over,
});

function make(over: { live?: unknown; disk?: unknown; op?: Partial<BoxOpDoc> | null; claim?: unknown } = {}) {
  const registry = new BoxActivityRegistry();
  const stored: BoxOpDoc | null = over.op === null ? null : ({
    _id: 'op_1', boxId: 'v-create-1', vmAzureId: VM_ID, vmId: 'vm-guid-1', accountId: 'a1', subscriptionId: 'sub-1',
    state: 'unknown', open: true, inventoried: true, acknowledged: false, owner: { processBootId: 'p0', attempt: 'a-0' },
    steps: [{ kind: 'vm', status: 'unknown', uncertainSince: null, decision: 'delete', name: 'box' } as BoxOpStepDoc],
    createdAt: new Date(), updatedAt: new Date(), autoRetry: { count: 0, nextAt: null, stoppedReason: null }, choices: { dataDisks: null },
    seenAt: null, boxName: 'box', ...over.op,
  } as BoxOpDoc);
  const ops = {
    accept: jest.fn(async () => undefined),
    get: jest.fn(async () => stored),
    findOpenByBox: jest.fn(async () => null),
    claim: jest.fn(async (_c: OrgContext, _id: string, _a: string, owner: BoxOpDoc['owner']) =>
      ('claim' in over ? over.claim : stored ? { ...stored, owner } : null)),
    write: jest.fn(async () => undefined),
    closeFailed: jest.fn(async () => undefined),
    markSeen: jest.fn(async () => true),
    listForView: jest.fn(async () => (stored ? [stored] : [])),
  };
  const executor = { run: jest.fn(async (_c: OrgContext, op: BoxOpDoc) => ({ ...op, state: 'completed', open: false })) };
  const azure = {
    readVm: jest.fn(async () => ('live' in over ? over.live : liveVm())),
    readResource: jest.fn(async () => ('disk' in over ? over.disk : null)),
  };
  const accounts = { get: jest.fn(async () => ACCT) };
  const creds = { toAccountRef: jest.fn(async () => ACCOUNT_REF) };
  const audit = { append: jest.fn(async () => ({})) };
  const svc = new BoxOperationsService(ops as never, executor as never, registry, azure as never, accounts as never, creds as never, audit as never);
  return { svc, ops, executor, azure, registry, audit };
}

const accept = (s: BoxOperationsService, dataDisks: 'delete' | 'keep' | null = null, vm: Record<string, unknown> = VM) =>
  s.withDelete('v-create-1', () => s.acceptAndRun(ctx, { acct: ACCT as never, account: ACCOUNT_REF as never, vm: vm as never, nonce: NONCE, dataDisks }));

describe('BoxOperationsService.acceptAndRun — the guards that need the live VM (B1)', () => {
  it('records the operation with the live instance id, the recorded OS-disk identity and the RG scope, then runs it', async () => {
    const { svc, ops, executor, audit } = make();
    const view = await accept(svc, 'keep');
    const op = (ops.accept.mock.calls[0] as unknown[])[1] as BoxOpDoc;
    expect(op).toMatchObject({
      boxId: 'v-create-1', createId: 'v-create-1', vmId: 'vm-guid-1', createdOsDiskId: 'os-uid', scopeRg: 'spot-rg',
      subscriptionId: 'sub-1', choices: { dataDisks: 'keep' }, state: 'running', open: true, inventoried: false,
    });
    expect(ops.accept.mock.invocationCallOrder[0]).toBeLessThan(executor.run.mock.invocationCallOrder[0]);
    expect(audit.append).toHaveBeenCalledWith(ctx, expect.objectContaining({ action: 'delete', vmAzureId: VM_ID }));
    expect(view.state).toBe('completed');
  });

  it('a box the app did not create (an adopted VM: no create id on the VM) → 409, nothing recorded', async () => {
    const { svc, ops, executor } = make({ live: liveVm({ tags: { [TAG.managedBy]: MANAGED_BY_VALUE, [TAG.spotOrg]: NONCE } }) });
    await expect(accept(svc, 'keep')).rejects.toThrow(/not created by the app/);
    expect(ops.accept).not.toHaveBeenCalled();
    expect(executor.run).not.toHaveBeenCalled();
  });

  it('a VM whose create id names ANOTHER box → 409', async () => {
    const { svc, ops } = make({ live: liveVm({ tags: boxTags('v-other') }) });
    await expect(accept(svc, 'keep')).rejects.toBeInstanceOf(ConflictException);
    expect(ops.accept).not.toHaveBeenCalled();
  });

  it('a row the worker discovered (keyed by the ARM id, no recorded create id) → 409, never guessed', async () => {
    const { svc, ops } = make();
    await expect(accept(svc, 'keep', { ...VM, _id: VM_ID })).rejects.toBeInstanceOf(ConflictException);
    expect(ops.accept).not.toHaveBeenCalled();
  });

  it('Azure reports no instance id → 409 (the delete could not be tracked safely)', async () => {
    const { svc, ops } = make({ live: liveVm({ vmId: null }) });
    await expect(accept(svc, 'keep')).rejects.toThrow(/instance id/);
    expect(ops.accept).not.toHaveBeenCalled();
  });

  it('the VM is gone → 404', async () => {
    const { svc } = make({ live: null });
    await expect(accept(svc, 'keep')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('DISKS: an app-created data disk and no choice → 400 before anything is recorded', async () => {
    const appDisk = { id: DATA_ID, tags: { [TAG.managedBy]: MANAGED_BY_VALUE, [TAG.spotOrg]: NONCE, [TAG.spotCreatedBy]: NONCE } };
    const { svc, ops } = make({ live: liveVm({ dataDisks: [{ id: DATA_ID }] }), disk: appDisk });
    await expect(accept(svc, null)).rejects.toBeInstanceOf(BadRequestException);
    expect(ops.accept).not.toHaveBeenCalled();
  });

  it('DISKS: only data disks the app did NOT create → no choice needed (they are always kept)', async () => {
    const foreign = { id: DATA_ID, tags: { [TAG.managedBy]: MANAGED_BY_VALUE, [TAG.spotOrg]: NONCE } };
    const { svc, ops } = make({ live: liveVm({ dataDisks: [{ id: DATA_ID }] }), disk: foreign });
    await accept(svc, null);
    expect(ops.accept).toHaveBeenCalled();
  });

  it('W6 review G2: an app-created data disk OUTSIDE the delete\'s scope needs no choice — the same rule the dialog and the executor apply', async () => {
    // the dialog lists it under "these stay" (isAppDataDisk is scope-bound) and the executor keeps it for safety, so a
    // choice the dialog never offered must not be demanded here
    const elsewhere = '/subscriptions/sub-1/resourceGroups/other-rg/providers/Microsoft.Compute/disks/box-data';
    const appDisk = { id: elsewhere, tags: { [TAG.managedBy]: MANAGED_BY_VALUE, [TAG.spotOrg]: NONCE, [TAG.spotCreatedBy]: NONCE } };
    const { svc, ops } = make({ live: liveVm({ dataDisks: [{ id: elsewhere }] }), disk: appDisk });
    await accept(svc, null);
    expect(ops.accept).toHaveBeenCalled();
  });

  it('createIdOf: a recorded create id wins; a reservation id is one; an ARM-id key is not', () => {
    expect(createIdOf({ _id: 'v1', createId: 'c9' })).toBe('c9');
    expect(createIdOf({ _id: 'v1' })).toBe('v1');
    expect(createIdOf({ _id: VM_ID })).toBeNull();
  });
});

describe('BoxOperationsService — the registry', () => {
  it('withDelete refuses while an action runs on the box, and releases on success and on failure', async () => {
    const { svc, registry } = make();
    expect(registry.tryBeginAction('b1')).toBe(true);
    await expect(svc.withDelete('b1', async () => 1)).rejects.toBeInstanceOf(ConflictException);
    registry.endAction('b1');
    await expect(svc.withDelete('b1', async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(registry.deleteRunning('b1')).toBe(false);
    expect(registry.tryBeginAction('b1')).toBe(true);
  });
});

describe('BoxOperationsService — Resume / Cancel / Acknowledge eligibility (A5)', () => {
  it('Resume claims a NEW attempt and runs the executor with it', async () => {
    const { svc, ops, executor, registry } = make();
    await svc.resume(ctx, 'op_1');
    const owner = (ops.claim.mock.calls[0] as unknown[])[3] as BoxOpDoc['owner'];
    expect((ops.claim.mock.calls[0] as unknown[])[2]).toBe('a-0'); // conditional on the attempt it read
    expect(owner).toMatchObject({ processBootId: registry.processBootId });
    expect(owner.attempt).not.toBe('a-0');
    expect(((executor.run.mock.calls[0] as unknown[])[1] as BoxOpDoc).owner).toEqual(owner);
  });

  it.each([['failed'], ['completed']])('Resume of a %s operation → 409, nothing claimed', async (state) => {
    const { svc, ops } = make({ op: { state: state as BoxOpDoc['state'], open: false } });
    await expect(svc.resume(ctx, 'op_1')).rejects.toBeInstanceOf(ConflictException);
    expect(ops.claim).not.toHaveBeenCalled();
  });

  it('W4A-B2: eligibility is part of the claim itself, so a stale "still running" read cannot resume a finished delete', async () => {
    const { svc, ops, executor } = make({ claim: null }); // the operation finished between the read and the claim
    await expect(svc.resume(ctx, 'op_1')).rejects.toThrow(/finished or another attempt/);
    expect((ops.claim.mock.calls[0] as unknown[])[4]).toEqual({ open: true, state: { $in: ['running', 'unknown', 'partial-failed'] } });
    expect(executor.run).not.toHaveBeenCalled();
  });

  it('Cancel and Acknowledge claim with their own eligibility too', async () => {
    const c = make();
    await c.svc.cancel(ctx, 'op_1');
    expect((c.ops.claim.mock.calls[0] as unknown[])[4]).toEqual({ open: true, state: { $in: ['running', 'unknown'] } });
    const settled = [{ kind: 'vm', status: 'removed' }, { kind: 'store-row', decision: 'store', status: 'done' }] as BoxOpStepDoc[];
    const a = make({ op: { state: 'partial-failed', steps: settled } });
    await a.svc.acknowledge(ctx, 'op_1');
    expect((a.ops.claim.mock.calls[0] as unknown[])[4]).toEqual({ state: 'partial-failed', acknowledged: false });
  });

  it('Resume while another attempt runs in this process → 409; a lost claim → 409, nothing run', async () => {
    const busy = make();
    busy.registry.tryBeginDelete('v-create-1');
    await expect(busy.svc.resume(ctx, 'op_1')).rejects.toBeInstanceOf(ConflictException);
    const lost = make({ claim: null });
    await expect(lost.svc.resume(ctx, 'op_1')).rejects.toBeInstanceOf(ConflictException);
    expect(lost.executor.run).not.toHaveBeenCalled();
  });

  it('an unknown id (or another org\'s) → 404', async () => {
    const { svc } = make({ op: null });
    await expect(svc.resume(ctx, 'nope')).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.cancel(ctx, 'nope')).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.acknowledge(ctx, 'nope')).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.get(ctx, 'nope')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('Cancel while nothing was sent and the VM is unchanged → failed "cancelled", fence cleared, audited', async () => {
    const { svc, ops, audit } = make();
    const view = await svc.cancel(ctx, 'op_1');
    expect(view.state).toBe('failed');
    expect(view.steps[0]).toMatchObject({ status: 'failed', reason: expect.stringMatching(/cancelled/) });
    // closed AND unfenced in one transaction (review W4A-B1) — never two separate writes
    expect(ops.closeFailed).toHaveBeenCalledWith(ctx, expect.objectContaining({ _id: 'op_1', boxId: 'v-create-1' }), expect.any(String),
      { steps: [expect.objectContaining({ status: 'failed' })] });
    expect(ops.write).not.toHaveBeenCalled();
    expect(audit.append).toHaveBeenCalledWith(ctx, expect.objectContaining({ action: 'delete-cancelled' }));
  });

  it('Cancel is refused once a VM DELETE may have reached Azure (uncertainSince) — Resume is the way out', async () => {
    const { svc, ops } = make({ op: { steps: [{ kind: 'vm', status: 'unknown', uncertainSince: new Date() } as BoxOpStepDoc] } });
    await expect(svc.cancel(ctx, 'op_1')).rejects.toThrow(/use Resume/);
    expect(ops.closeFailed).not.toHaveBeenCalled();
  });

  it('Cancel is refused when the fresh read shows the VM Deleting, gone, or replaced', async () => {
    for (const live of [liveVm({ provisioningState: 'Deleting' }), null, liveVm({ vmId: 'other' })]) {
      const { svc, ops } = make({ live });
      await expect(svc.cancel(ctx, 'op_1')).rejects.toBeInstanceOf(ConflictException);
      expect(ops.closeFailed).not.toHaveBeenCalled();
    }
  });

  it('Acknowledge only a partly failed delete whose own records are settled', async () => {
    const settled = [
      { kind: 'vm', status: 'removed' }, { kind: 'nic', status: 'failed' },
      { kind: 'store-row', decision: 'store', status: 'done' }, { kind: 'store-audit', decision: 'store', status: 'done' },
    ] as BoxOpStepDoc[];
    const ok = make({ op: { state: 'partial-failed', steps: settled } });
    const view = await ok.svc.acknowledge(ctx, 'op_1');
    expect(view).toMatchObject({ acknowledged: true });
    expect(ok.ops.write).toHaveBeenCalledWith(ctx, 'op_1', expect.any(String), { acknowledged: true, open: false });

    const unsettled = make({ op: { state: 'partial-failed', steps: [settled[0], { kind: 'store-row', decision: 'store', status: 'failed' } as BoxOpStepDoc] } });
    await expect(unsettled.svc.acknowledge(ctx, 'op_1')).rejects.toThrow(/Resume first/);
    const notPartial = make({ op: { state: 'unknown' } });
    await expect(notPartial.svc.acknowledge(ctx, 'op_1')).rejects.toBeInstanceOf(ConflictException);
  });

  it('the list marks an operation whose attempt runs right now: no owner action is offered for it', async () => {
    const { svc, registry } = make();
    registry.tryBeginDelete('v-create-1');
    const [row] = await svc.list(ctx);
    expect(row.allowed).toEqual({ resume: false, cancel: false, acknowledge: false });
  });
});
