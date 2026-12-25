/**
 * The journaled box delete (LIFE-1 Part 2, design/BOX-LIFECYCLE-PLAN.md) through the REAL Azure wrapper
 * (`AzureDeleteOps`) over FAKE SDK clients, so the 404 classification, the send/poll phases and the typed errors are
 * the production ones (AC4). The journal is an in-memory repo that enforces the attempt token like the Mongo one.
 *
 * Covers: AC1 order and scope · AC2 provenance (markers, create-id binding, OS-disk identity) · AC3 auto-delete
 * settings · AC4 the B4 transition table, VM-terminal precedence and the aggregate · AC5 independent child failures and
 * a failed row removal · the attempt token (a replaced attempt stops).
 */
import { TAG, MANAGED_BY_VALUE } from '../../azure/vm-tags';
import { AzureDeleteOps } from '../../azure/azure-delete-ops.service';
import { StaleAttemptError, type BoxOpDoc, type BoxOpStepDoc } from '../repos/box-operations.repo';
import type { OrgContext } from '../org.service';
import { Logger } from '@nestjs/common';
import { aggregate, BoxDeleteExecutor, isPermanentFailure, toBoxOperationV1 } from './box-delete.executor';

jest.mock('../../azure/azure-credential', () => ({
  ...jest.requireActual('../../azure/azure-credential'),
  credentialFor: () => ({}),
}));
jest.mock('@azure/arm-compute', () => ({
  ComputeManagementClient: function ComputeManagementClient() {
    return { virtualMachines: mockSdkCollection('Microsoft.Compute/virtualMachines'), disks: mockSdkCollection('Microsoft.Compute/disks') };
  },
}));
jest.mock('@azure/arm-network', () => ({
  NetworkManagementClient: function NetworkManagementClient() {
    return {
      networkInterfaces: mockSdkCollection('Microsoft.Network/networkInterfaces'),
      publicIPAddresses: mockSdkCollection('Microsoft.Network/publicIPAddresses'),
      networkSecurityGroups: mockSdkCollection('Microsoft.Network/networkSecurityGroups'),
    };
  },
}));

// ── the fake Azure: resources by full id, per-id behaviours, and the order deletes were SENT ──────────────────────

const SUB = 'sub-1';
const RG = 'spot-rg';
const NONCE = 'naaaaaaaaaaaaaaaaaaaaaaaa';
const CREATE = 'v-create-1';
const fullId = (type: string, name: string, rg = RG) => `/subscriptions/${SUB}/resourceGroups/${rg}/providers/${type}/${name}`;
const VM_ID = fullId('Microsoft.Compute/virtualMachines', 'box');
const NIC_ID = fullId('Microsoft.Network/networkInterfaces', 'box-nic');
const IP_ID = fullId('Microsoft.Network/publicIPAddresses', 'box-ip');
const NSG_ID = fullId('Microsoft.Network/networkSecurityGroups', 'box-nsg');
const OS_ID = fullId('Microsoft.Compute/disks', 'box-os');
const DATA_ID = fullId('Microsoft.Compute/disks', 'box-data');

interface Behaviour { send?: unknown; poll?: unknown; resumePoll?: unknown; getError?: unknown; getErrorTimes?: number; deletingFor?: number }
const mockWorld = new Map<string, Record<string, unknown>>();
const mockBehaviour = new Map<string, Behaviour>();
const mockSent: string[] = [];
/** Ordered record of journal writes and SDK sends, for the write-ahead test. */
const mockEvents: string[] = [];
/** Deletes RESUMED from a serialized poller (no new request sent). */
const mockResumed: string[] = [];
const k = (id: string) => id.toLowerCase();
/** Deep copy that keeps Dates in THIS realm (Node's structuredClone makes Dates jest's `instanceof` does not accept). */
function clone<T>(v: T): T {
  if (v instanceof Date) return new Date(v.getTime()) as T;
  if (Array.isArray(v)) return v.map(clone) as T;
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([key, x]) => [key, clone(x)])) as T;
  return v;
}

function mockSdkCollection(type: string) {
  return {
    get: async (rg: string, name: string) => {
      const id = fullId(type, name, rg);
      const b = mockBehaviour.get(k(id));
      if (b?.getError && (b.getErrorTimes === undefined || b.getErrorTimes-- > 0)) throw b.getError;
      const r = mockWorld.get(k(id));
      if (!r) throw Object.assign(new Error('not found'), { statusCode: 404, code: 'ResourceNotFound' });
      if (b?.deletingFor !== undefined) {
        if (b.deletingFor-- <= 0) { mockWorld.delete(k(id)); throw Object.assign(new Error('gone'), { statusCode: 404, code: 'NotFound' }); }
        return { ...clone(r), provisioningState: 'Deleting' };
      }
      return clone(r);
    },
    beginDelete: async (rg: string, name: string, options?: { resumeFrom?: string }) => {
      const id = fullId(type, name, rg);
      const b = mockBehaviour.get(k(id));
      if (options?.resumeFrom) {
        // resuming a stored poller sends nothing; it only waits for the operation that was already accepted
        if (JSON.parse(options.resumeFrom).state?.id !== id) throw new Error('resumed a poller for another resource');
        mockResumed.push(id);
        return { pollUntilDone: async () => { if (b?.resumePoll) throw b.resumePoll; mockWorld.delete(k(id)); } };
      }
      if (b?.send) throw b.send;
      mockSent.push(id);
      mockEvents.push(`send:${id}`);
      return {
        pollUntilDone: async () => {
          if (b?.poll) throw b.poll;
          mockWorld.delete(k(id));
        },
        toString: () => JSON.stringify({ state: { id, status: 'running' } }),
      };
    },
  };
}

const markers = (extra: Record<string, string> = {}) => ({
  [TAG.managedBy]: MANAGED_BY_VALUE, [TAG.spotOrg]: NONCE, [TAG.spotCreateId]: CREATE, ...extra,
});

function seedWorld(over: { vm?: Record<string, unknown>; nic?: Record<string, unknown>; ip?: Record<string, unknown>; nsg?: Record<string, unknown>; os?: Record<string, unknown>; data?: Record<string, unknown> } = {}) {
  mockWorld.clear(); mockBehaviour.clear(); mockSent.length = 0; mockEvents.length = 0; mockResumed.length = 0;
  mockWorld.set(k(VM_ID), {
    id: VM_ID, name: 'box', vmId: 'vm-guid-1', tags: markers(), provisioningState: 'Succeeded',
    storageProfile: {
      osDisk: { name: 'box-os', managedDisk: { id: OS_ID }, deleteOption: 'Detach' },
      dataDisks: [{ name: 'box-data', lun: 0, managedDisk: { id: DATA_ID }, deleteOption: 'Detach' }],
    },
    networkProfile: { networkInterfaces: [{ id: NIC_ID, deleteOption: 'Detach' }] },
    ...over.vm,
  });
  mockWorld.set(k(NIC_ID), {
    id: NIC_ID, name: 'box-nic', resourceGuid: 'nic-guid', tags: markers(), networkSecurityGroup: { id: NSG_ID },
    ipConfigurations: [{ publicIPAddress: { id: IP_ID, deleteOption: 'Detach' } }], ...over.nic,
  });
  mockWorld.set(k(IP_ID), { id: IP_ID, name: 'box-ip', resourceGuid: 'ip-guid', tags: markers(), provisioningState: 'Succeeded', ...over.ip });
  mockWorld.set(k(NSG_ID), { id: NSG_ID, name: 'box-nsg', resourceGuid: 'nsg-guid', tags: markers(), provisioningState: 'Succeeded', ...over.nsg });
  mockWorld.set(k(OS_ID), { id: OS_ID, name: 'box-os', uniqueId: 'os-uid', tags: {}, provisioningState: 'Succeeded', ...over.os });
  mockWorld.set(k(DATA_ID), {
    id: DATA_ID, name: 'box-data', uniqueId: 'data-uid', provisioningState: 'Succeeded',
    tags: { [TAG.managedBy]: MANAGED_BY_VALUE, [TAG.spotOrg]: NONCE, [TAG.spotCreatedBy]: NONCE }, ...over.data,
  });
}

// ── the journal: an in-memory repo enforcing the attempt token like MongoBoxOperationsRepo.write ────────────────

const ctx = { orgId: 'o1', userId: 'u1' } as OrgContext;
const ACCOUNT = { subscriptionId: SUB } as never;

function newOp(over: Partial<BoxOpDoc> = {}): BoxOpDoc {
  const now = new Date();
  return {
    _id: 'op_1', orgId: 'o1', kind: 'delete', boxId: CREATE, boxName: 'box', createId: CREATE, vmAzureId: VM_ID,
    vmId: 'vm-guid-1', createdOsDiskId: 'os-uid', accountId: 'a1', subscriptionId: SUB, scopeRg: RG, actorUserId: 'u1',
    choices: { dataDisks: 'delete' }, state: 'running', open: true, inventoried: false, acknowledged: false, seenAt: null,
    autoRetry: { count: 0, nextAt: null, stoppedReason: null }, owner: { processBootId: 'p1', attempt: 'a-1' }, steps: [],
    createdAt: now, updatedAt: now, rev: 0, ...over,
  };
}

function harness(op: BoxOpDoc) {
  const db = { doc: clone(op), removeResult: 'removed' as 'removed' | 'replaced' | 'gone', removeError: null as Error | null, fenceCleared: false,
    registryResult: 'removed' as 'removed' | 'kept-op' | 'absent', registryError: null as Error | null };
  const repo = {
    write: jest.fn(async (_c: OrgContext, id: string, attempt: string, set: Record<string, unknown>) => {
      if (db.doc.owner.attempt !== attempt) throw new StaleAttemptError(id);
      for (const [key, v] of Object.entries(set)) {
        if (key.startsWith('steps.')) db.doc.steps[Number(key.slice(6))] = clone(v) as BoxOpStepDoc;
        else (db.doc as Record<string, unknown>)[key] = clone(v);
      }
    }),
    closeFailed: jest.fn(async (_c: OrgContext, o: { _id: string }, attempt: string, set: Record<string, unknown>) => {
      // one transaction in Mongo: the close and the fence release land together, conditional on the attempt
      if (db.doc.owner.attempt !== attempt) throw new StaleAttemptError(o._id);
      Object.assign(db.doc, clone(set), { state: 'failed', open: false });
      db.fenceCleared = true;
    }),
    removeRowAndIdle: jest.fn(async () => {
      if (db.removeError) throw db.removeError;
      return db.removeResult;
    }),
  };
  const audit = { append: jest.fn(async () => ({})) };
  // the registry repository (OwnershipRepo): `removeOnBoxDelete` is the one call the bookkeeping step makes (§13.3, §13.11)
  const registry = {
    removeOnBoxDelete: jest.fn(async (): Promise<'removed' | 'kept-op' | 'absent'> => {
      if (db.registryError) throw db.registryError;
      return db.registryResult;
    }),
  };
  const ex = new BoxDeleteExecutor(repo as never, new AzureDeleteOps(), audit as never, registry as never);
  ex.watch = { tries: 5, intervalMs: 0, sleep: async () => undefined };
  /** Resume as a NEW attempt over what the journal holds (what BoxOperationsService.resume does after `claim`). */
  const resume = async (attempt: string) => {
    db.doc.owner = { processBootId: 'p2', attempt };
    return ex.run(ctx, clone(db.doc), ACCOUNT, { orgNonce: NONCE });
  };
  return { db, repo, audit, registry, ex, run: () => ex.run(ctx, op, ACCOUNT, { orgNonce: NONCE }), resume };
}

const step = (d: BoxOpDoc, kind: string) => d.steps.find((s) => s.kind === kind)!;
const azureError = (statusCode: number | undefined, code: string, message = code, retryAfter?: string) =>
  Object.assign(new Error(message), {
    ...(statusCode === undefined ? {} : { statusCode }), code,
    ...(retryAfter ? { response: { headers: { get: (n: string) => (n === 'retry-after' ? retryAfter : undefined) } } } : {}),
  });

beforeEach(() => seedWorld());

// ── AC1 / AC2 / AC3 ─────────────────────────────────────────────────────────────────────────────────────────

describe('BoxDeleteExecutor — what is deleted, and in what order', () => {
  it('AC1: VM first, then NIC → IP → NIC NSG → OS disk → data disk; then the row and the audit result; completed', async () => {
    const { db, repo, audit, run } = harness(newOp());
    const done = await run();
    expect(mockSent).toEqual([VM_ID, NIC_ID, IP_ID, NSG_ID, OS_ID, DATA_ID]);
    expect(done.state).toBe('completed');
    expect(db.doc.state).toBe('completed');
    expect(db.doc.open).toBe(false);
    expect(db.doc.steps.map((s) => [s.kind, s.status])).toEqual([
      ['vm', 'removed'], ['nic', 'removed'], ['public-ip', 'removed'], ['nsg', 'removed'], ['os-disk', 'removed'],
      ['data-disk', 'removed'], ['store-row', 'done'], ['store-audit', 'done'],
    ]);
    expect(repo.removeRowAndIdle).toHaveBeenCalledWith(ctx, CREATE, 'op_1', 'vm-guid-1');
    expect(audit.append).toHaveBeenCalledWith(ctx, expect.objectContaining({ action: 'delete', providerEventId: 'box-op:op_1:result' }));
    expect(repo.closeFailed).not.toHaveBeenCalled(); // the fenced row itself was removed
  });

  it('every step is journaled as `sending` BEFORE Azure is asked to delete it (write-ahead)', async () => {
    const { repo, run } = harness(newOp());
    const realWrite = repo.write.getMockImplementation()!;
    repo.write.mockImplementation(async (c, id, a, set: Record<string, unknown>) => {
      for (const v of Object.values(set)) if ((v as BoxOpStepDoc)?.status === 'sending') mockEvents.push(`journal:${(v as BoxOpStepDoc).resourceId}`);
      return realWrite(c, id, a, set);
    });
    await run();
    expect(mockEvents.slice(0, 2)).toEqual([`journal:${VM_ID}`, `send:${VM_ID}`]);
    for (const id of [NIC_ID, IP_ID, NSG_ID, OS_ID, DATA_ID]) {
      expect(mockEvents.indexOf(`journal:${id}`)).toBeGreaterThan(-1);
      expect(mockEvents.indexOf(`journal:${id}`)).toBeLessThan(mockEvents.indexOf(`send:${id}`));
    }
  });

  it('DISKS=keep: the app-created data disk is kept (not sent), listed as kept; the operation completes', async () => {
    const { db, run } = harness(newOp({ choices: { dataDisks: 'keep' } }));
    await run();
    expect(mockSent).not.toContain(DATA_ID);
    expect(step(db.doc, 'data-disk')).toMatchObject({ decision: 'keep-by-choice', status: 'kept' });
    expect(db.doc.state).toBe('completed');
  });

  // ── REQ-BOX-TEMPLATE F1-01 / AC15 (vi): the choice binds to the disks the dialog SHOWED, by id AND Azure instance ──────────────
  describe('identity-bound data-disk choice (dataDiskIds)', () => {
    const LATE_ID = fullId('Microsoft.Compute/disks', 'late-disk');
    const appTags = { [TAG.managedBy]: MANAGED_BY_VALUE, [TAG.spotOrg]: NONCE, [TAG.spotCreatedBy]: NONCE };
    /** The box has TWO app data disks now: the one shown (box-data) and one that attached after the person confirmed. */
    function withLateDisk() {
      seedWorld({
        vm: {
          storageProfile: {
            osDisk: { name: 'box-os', managedDisk: { id: OS_ID }, deleteOption: 'Detach' },
            dataDisks: [
              { name: 'box-data', lun: 0, managedDisk: { id: DATA_ID }, deleteOption: 'Detach' },
              { name: 'late-disk', lun: 1, managedDisk: { id: LATE_ID }, deleteOption: 'Detach' },
            ],
          },
        },
      });
      mockWorld.set(k(LATE_ID), { id: LATE_ID, name: 'late-disk', uniqueId: 'late-uid', provisioningState: 'Succeeded', tags: appTags });
    }
    const shown = (id: string, instanceId: string) => ({ id: id.toLowerCase(), instanceId });

    it('deletes the disk that was shown and KEEPS one that attached after the person confirmed, saying why', async () => {
      withLateDisk();
      const { db, run } = harness(newOp({ choices: { dataDisks: 'delete', dataDiskIds: [shown(DATA_ID, 'data-uid')] } }));
      await run();
      expect(mockSent).toContain(DATA_ID);
      expect(mockSent).not.toContain(LATE_ID);
      const late = db.doc.steps.find((x) => x.name === 'late-disk')!;
      expect(late).toMatchObject({ kind: 'data-disk', decision: 'keep-by-choice', status: 'kept' });
      expect(late.reason).toMatch(/not among the disks you were shown/);
      expect(db.doc.state).toBe('completed'); // a kept disk is listed, not a failure
    });

    it('an EMPTY list with the choice "delete" deletes no data disk at all', async () => {
      withLateDisk();
      const { db, run } = harness(newOp({ choices: { dataDisks: 'delete', dataDiskIds: [] } }));
      await run();
      expect(mockSent).not.toContain(DATA_ID);
      expect(mockSent).not.toContain(LATE_ID);
      expect(db.doc.steps.filter((x) => x.kind === 'data-disk').every((x) => x.status === 'kept')).toBe(true);
    });

    it('a DIFFERENT disk instance at a shown address is not the disk the person chose: kept', async () => {
      const { db, run } = harness(newOp({ choices: { dataDisks: 'delete', dataDiskIds: [shown(DATA_ID, 'some-other-uid')] } }));
      await run();
      expect(mockSent).not.toContain(DATA_ID);
      expect(step(db.doc, 'data-disk')).toMatchObject({ decision: 'keep-by-choice', status: 'kept' });
    });

    it('the list is compared case-insensitively on the ARM id', async () => {
      const { run } = harness(newOp({ choices: { dataDisks: 'delete', dataDiskIds: [shown(DATA_ID.toUpperCase(), 'data-uid')] } }));
      await run();
      expect(mockSent).toContain(DATA_ID);
    });

    it('the choice "keep" with a list keeps the shown disk AND the late one — nothing is ever deleted by it', async () => {
      withLateDisk();
      const { run } = harness(newOp({ choices: { dataDisks: 'keep', dataDiskIds: [shown(DATA_ID, 'data-uid')] } }));
      await run();
      expect(mockSent).not.toContain(DATA_ID);
      expect(mockSent).not.toContain(LATE_ID);
    });

    it('a shown disk the app did not create is still skipped for safety, listed or not', async () => {
      seedWorld({ data: { tags: { [TAG.managedBy]: MANAGED_BY_VALUE, [TAG.spotOrg]: NONCE } } });
      const { db, run } = harness(newOp({ choices: { dataDisks: 'delete', dataDiskIds: [shown(DATA_ID, 'data-uid')] } }));
      await run();
      expect(mockSent).not.toContain(DATA_ID);
      expect(step(db.doc, 'data-disk')).toMatchObject({ decision: 'skip-for-safety', status: 'skipped' });
    });
  });

  it('AC2: a data disk without a creation marker is never deleted, even with the choice "delete"', async () => {
    seedWorld({ data: { tags: { [TAG.managedBy]: MANAGED_BY_VALUE, [TAG.spotOrg]: NONCE } } }); // adoption-stamped only
    const { db, run } = harness(newOp());
    await run();
    expect(mockSent).not.toContain(DATA_ID);
    expect(step(db.doc, 'data-disk')).toMatchObject({ decision: 'skip-for-safety', status: 'skipped' });
    expect(step(db.doc, 'data-disk').reason).toMatch(/not created by the app/);
  });

  it('AC2: a kept disk re-used from ANOTHER box (its create id differs) is still the app\'s and follows the choice', async () => {
    seedWorld({ data: { tags: markers({ [TAG.spotCreateId]: 'v-other-box' }) } });
    const { run } = harness(newOp());
    await run();
    expect(mockSent).toContain(DATA_ID);
  });

  it('AC2: a NIC created for a DIFFERENT box is skipped, and the IP/NSG attached to it are skipped with it', async () => {
    seedWorld({ nic: { tags: markers({ [TAG.spotCreateId]: 'v-other-box' }) } });
    const { db, run } = harness(newOp());
    await run();
    expect(mockSent).toEqual([VM_ID, OS_ID, DATA_ID]);
    expect(step(db.doc, 'nic')).toMatchObject({ decision: 'skip-for-safety', status: 'skipped' });
    expect(step(db.doc, 'public-ip')).toMatchObject({ status: 'skipped', reason: 'it is attached to a network card the app keeps' });
    expect(step(db.doc, 'nsg')).toMatchObject({ status: 'skipped' });
    expect(db.doc.state).toBe('completed'); // kept parts are listed; nothing failed
  });

  it('AC2: an IP the app added later for the box (spotCreatedBy only) is deleted with it', async () => {
    seedWorld({ ip: { tags: { [TAG.managedBy]: MANAGED_BY_VALUE, [TAG.spotOrg]: NONCE, [TAG.spotCreatedBy]: NONCE } } });
    const { run } = harness(newOp());
    await run();
    expect(mockSent).toContain(IP_ID);
  });

  it('AC2: the OS disk is deleted only when its uniqueId equals the recorded creation identity', async () => {
    const swapped = harness(newOp());
    seedWorld({ os: { uniqueId: 'a-swapped-in-disk' } });
    await swapped.run();
    expect(mockSent).not.toContain(OS_ID);
    expect(step(swapped.db.doc, 'os-disk')).toMatchObject({ decision: 'skip-for-safety', status: 'skipped' });

    seedWorld();
    const unrecorded = harness(newOp({ createdOsDiskId: null }));
    await unrecorded.run();
    expect(mockSent).not.toContain(OS_ID);
    expect(step(unrecorded.db.doc, 'os-disk').reason).toMatch(/no record of creating this system disk/);
  });

  it('a resource outside the operation\'s resource group is never deleted', async () => {
    const otherRgIp = fullId('Microsoft.Network/publicIPAddresses', 'box-ip', 'someone-elses-rg');
    seedWorld({ nic: { ipConfigurations: [{ publicIPAddress: { id: otherRgIp, deleteOption: 'Detach' } }] } });
    mockWorld.set(k(otherRgIp), { id: otherRgIp, name: 'box-ip', resourceGuid: 'ip-guid', tags: markers() });
    const { db, run } = harness(newOp());
    await run();
    expect(mockSent).not.toContain(otherRgIp);
    expect(step(db.doc, 'public-ip').status).toBe('skipped');
  });

  it.each([
    ['the NIC reference', { vm: { networkProfile: { networkInterfaces: [{ id: NIC_ID, deleteOption: 'Delete' }] } } }],
    ['the OS disk', { vm: { storageProfile: { osDisk: { name: 'box-os', managedDisk: { id: OS_ID }, deleteOption: 'Delete' }, dataDisks: [] } } }],
    ['the NIC\'s public IP', { nic: { ipConfigurations: [{ publicIPAddress: { id: IP_ID, deleteOption: 'Delete' } }] } }],
  ])('AC3: deleteOption=Delete on %s → failed before ANY delete; fence cleared; nothing else runs', async (_what, over) => {
    seedWorld(over as never);
    const { db, repo, run } = harness(newOp());
    await run();
    expect(mockSent).toEqual([]);
    expect(db.doc.state).toBe('failed');
    expect(step(db.doc, 'vm').reason).toMatch(/auto-delete settings/);
    expect(db.doc.steps.slice(1).every((s) => s.status !== 'planned' && s.status !== 'removed')).toBe(true);
    expect(repo.closeFailed).toHaveBeenCalledWith(ctx, expect.objectContaining({ _id: 'op_1', boxId: CREATE }), 'a-1', {});
    expect(repo.removeRowAndIdle).not.toHaveBeenCalled();
  });

  it('a VM replaced at the same address since acceptance (another vmId) → failed, nothing deleted, fence cleared', async () => {
    seedWorld({ vm: { vmId: 'a-new-vm' } });
    const { db, repo, run } = harness(newOp());
    await run();
    expect(mockSent).toEqual([]);
    expect(db.doc.state).toBe('failed');
    expect(repo.closeFailed).toHaveBeenCalled();
  });

  it('a VM whose create marker no longer names this box → failed, nothing deleted', async () => {
    seedWorld({ vm: { tags: markers({ [TAG.spotCreateId]: 'v-other-box' }) } });
    const { db, run } = harness(newOp());
    await run();
    expect(mockSent).toEqual([]);
    expect(step(db.doc, 'vm')).toMatchObject({ decision: 'skip-for-safety', status: 'skipped' });
    expect(db.doc.state).toBe('failed');
  });

  it('a VM already gone at inventory: only our records go; the result says its parts could not be listed', async () => {
    mockWorld.delete(k(VM_ID));
    const { db, run } = harness(newOp());
    const done = await run();
    expect(mockSent).toEqual([]);
    expect(db.doc.state).toBe('completed');
    expect(toBoxOperationV1(done, false).summary).toMatch(/could not be listed/);
  });

  it('an inventory that cannot read Azure is NOT a failure: unknown, nothing sent, the fence kept, Cancel allowed', async () => {
    mockBehaviour.set(k(VM_ID), { getError: azureError(503, 'ServiceUnavailable') });
    const { db, repo, run } = harness(newOp());
    const done = await run();
    expect(mockSent).toEqual([]);
    expect(db.doc.state).toBe('unknown');
    expect(db.doc.inventoried).toBe(false);
    expect(repo.closeFailed).not.toHaveBeenCalled();
    expect(toBoxOperationV1(done, false).allowed).toMatchObject({ resume: true, cancel: true });
  });
});

// ── AC4: the B4 transition table ──────────────────────────────────────────────────────────────────────────────

describe('BoxDeleteExecutor — the B4 transition table (through the real wrapper)', () => {
  it('planned | DELETE refused temporarily (429) → unknown, uncertainSince set, notBefore from Retry-After; op unknown, fenced', async () => {
    mockBehaviour.set(k(VM_ID), { send: azureError(429, 'TooManyRequests', 'throttled', '30') });
    const { db, repo, run } = harness(newOp());
    const before = Date.now();
    await run();
    const vm = step(db.doc, 'vm');
    expect(vm.status).toBe('unknown');
    expect(vm.uncertainSince).toBeInstanceOf(Date);
    expect(vm.notBefore!.getTime()).toBeGreaterThanOrEqual(before + 29_000);
    expect(db.doc.state).toBe('unknown');
    expect(db.doc.steps.slice(1, 6).every((s) => s.status === 'planned')).toBe(true); // children wait for the VM
    expect(repo.closeFailed).not.toHaveBeenCalled();
  });

  it('planned | DELETE rejected definitively (400), nothing uncertain → failed with lastMaterial; op failed; fence cleared', async () => {
    mockBehaviour.set(k(VM_ID), { send: azureError(400, 'OperationNotAllowed') });
    const { db, repo, run } = harness(newOp());
    await run();
    const vm = step(db.doc, 'vm');
    expect(vm).toMatchObject({ status: 'failed', lastMaterial: expect.objectContaining({ status: 400, code: 'OperationNotAllowed' }) });
    expect(db.doc.state).toBe('failed');
    expect(db.doc.steps.slice(1).every((s) => ['not-run', 'kept', 'skipped'].includes(s.status))).toBe(true); // VM-terminal precedence
    expect(repo.closeFailed).toHaveBeenCalled();
  });

  it('sent | LRO terminal failure (core-lro "has failed") → failed with the Azure code as lastMaterial', async () => {
    mockBehaviour.set(k(NIC_ID), { poll: new Error('The long-running operation has failed. InUseNetworkInterfaceCannotBeDeleted. in use') });
    const { db, run } = harness(newOp());
    await run();
    expect(step(db.doc, 'nic')).toMatchObject({ status: 'failed', lastMaterial: expect.objectContaining({ code: 'InUseNetworkInterfaceCannotBeDeleted' }) });
  });

  it('W4A-A5: a REFUSED poll (403 on the status read) is not a terminal failure → unknown, the fence kept', async () => {
    mockBehaviour.set(k(VM_ID), { poll: azureError(403, 'AuthorizationFailed') });
    const { db, repo, run } = harness(newOp());
    await run();
    expect(step(db.doc, 'vm')).toMatchObject({ status: 'unknown', uncertainSince: expect.any(Date) });
    expect(db.doc.state).toBe('unknown');
    expect(repo.closeFailed).not.toHaveBeenCalled();
  });

  it('sent | polling lost (transport fault) → unknown with uncertainSince and the poller kept; unknown and fenced', async () => {
    mockBehaviour.set(k(VM_ID), { poll: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) });
    const { db, repo, run } = harness(newOp());
    await run();
    expect(step(db.doc, 'vm')).toMatchObject({ status: 'unknown', uncertainSince: expect.any(Date), pollerState: expect.stringContaining(VM_ID) });
    expect(db.doc.state).toBe('unknown');
    expect(repo.closeFailed).not.toHaveBeenCalled();
  });

  it('sending found on resume → unknown → GET 404 → removed, and the rest runs', async () => {
    const h = harness(newOp());
    mockBehaviour.set(k(VM_ID), { poll: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) });
    await h.run();
    h.db.doc.steps[0].status = 'sending'; // the process died between the write-ahead and Azure's answer
    mockBehaviour.clear();
    mockWorld.delete(k(VM_ID)); // the DELETE had landed
    await h.resume('a-2');
    expect(step(h.db.doc, 'vm').status).toBe('removed');
    expect(h.db.doc.state).toBe('completed');
  });

  it('W4A-A8: unknown | stored poller state → the SAME operation is resumed, nothing re-sent → removed', async () => {
    const h = harness(newOp());
    mockBehaviour.set(k(VM_ID), { poll: Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }) });
    await h.run();
    mockBehaviour.clear();
    await h.resume('a-2');
    expect(mockSent.filter((id) => id === VM_ID)).toHaveLength(1);
    expect(mockResumed).toEqual([VM_ID]);
    expect(step(h.db.doc, 'vm')).toMatchObject({ status: 'removed', pollerState: null });
    expect(h.db.doc.state).toBe('completed');
  });

  it('unknown | same instance, provisioningState Deleting → sent, watched until gone → removed', async () => {
    const h = harness(newOp());
    mockBehaviour.set(k(VM_ID), { poll: Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }) });
    await h.run();
    expect(step(h.db.doc, 'vm').status).toBe('unknown');
    // the stored poller can no longer be followed (expired status URL) → resolved by observation instead
    mockBehaviour.set(k(VM_ID), { deletingFor: 2, resumePoll: azureError(404, 'NotFound') }); // Deleting twice, then 404
    await h.resume('a-2');
    expect(mockSent.filter((id) => id === VM_ID)).toHaveLength(1); // never re-sent while Azure is deleting it
    expect(mockResumed).toEqual([VM_ID]);
    expect(step(h.db.doc, 'vm').status).toBe('removed');
    expect(h.db.doc.state).toBe('completed');
  });

  it('unknown | same instance, not deleting, marker re-checked → DELETE re-sent; uncertainSince kept', async () => {
    const h = harness(newOp());
    mockBehaviour.set(k(VM_ID), { send: azureError(503, 'ServiceUnavailable') });
    await h.run();
    const since = step(h.db.doc, 'vm').uncertainSince;
    mockBehaviour.clear();
    await h.resume('a-2');
    expect(mockSent.filter((id) => id === VM_ID)).toHaveLength(1);
    expect(step(h.db.doc, 'vm').status).toBe('removed');
    expect(since).toBeInstanceOf(Date);
  });

  it('a rejected RE-send never turns an earlier, uncertain DELETE into a failure', async () => {
    const h = harness(newOp());
    mockBehaviour.set(k(VM_ID), { send: azureError(503, 'ServiceUnavailable') });
    await h.run();
    mockBehaviour.set(k(VM_ID), { send: azureError(409, 'Conflict') });
    await h.resume('a-2');
    expect(step(h.db.doc, 'vm')).toMatchObject({ status: 'unknown', lastMaterial: expect.objectContaining({ status: 409 }) });
    expect(h.db.doc.state).toBe('unknown');
  });

  it('unknown | GET shows a different instance → skipped (replaced) → op failed, nothing else deleted', async () => {
    const h = harness(newOp());
    mockBehaviour.set(k(VM_ID), { send: azureError(503, 'ServiceUnavailable') });
    await h.run();
    mockBehaviour.clear();
    (mockWorld.get(k(VM_ID)) as Record<string, unknown>).vmId = 'someone-recreated-it';
    await h.resume('a-2');
    expect(step(h.db.doc, 'vm')).toMatchObject({ status: 'skipped' });
    expect(mockSent).toEqual([]);
    expect(h.db.doc.state).toBe('failed');
  });

  it('unknown | observation unavailable → unknown, lastMaterial unchanged', async () => {
    const h = harness(newOp());
    mockBehaviour.set(k(VM_ID), { send: azureError(503, 'ServiceUnavailable') }); // an uncertain DELETE …
    await h.run();
    mockBehaviour.set(k(VM_ID), { send: azureError(409, 'Conflict') }); // … a rejected re-send records material …
    await h.resume('a-2');
    const material = step(h.db.doc, 'vm').lastMaterial;
    expect(material).toMatchObject({ status: 409, code: 'Conflict' });
    mockBehaviour.set(k(VM_ID), { getError: azureError(403, 'AuthorizationFailed') }); // … then the observation fails
    await h.resume('a-3');
    expect(step(h.db.doc, 'vm')).toMatchObject({ status: 'unknown', lastMaterial: material, category: 'forbidden' });
    expect(mockSent).toEqual([]);
  });

  it('planned | re-read: a child replaced since inventory (another resourceGuid) → skipped, never deleted', async () => {
    const h = harness(newOp());
    mockBehaviour.set(k(VM_ID), { send: azureError(503, 'ServiceUnavailable') });
    await h.run();
    mockBehaviour.clear();
    (mockWorld.get(k(IP_ID)) as Record<string, unknown>).resourceGuid = 'a-different-ip';
    await h.resume('a-2');
    expect(mockSent).not.toContain(IP_ID);
    expect(step(h.db.doc, 'public-ip').status).toBe('skipped');
  });

  it('planned | re-read: a child\'s creation marker removed since inventory → skipped, never deleted', async () => {
    const h = harness(newOp());
    mockBehaviour.set(k(VM_ID), { send: azureError(503, 'ServiceUnavailable') });
    await h.run();
    mockBehaviour.clear();
    (mockWorld.get(k(NSG_ID)) as Record<string, unknown>).tags = { [TAG.managedBy]: MANAGED_BY_VALUE };
    await h.resume('a-2');
    expect(mockSent).not.toContain(NSG_ID);
    expect(step(h.db.doc, 'nsg')).toMatchObject({ status: 'skipped', reason: expect.stringMatching(/creation marker changed/) });
  });

  it('a step waits for its Retry-After: an unknown step whose notBefore is in the future is not touched', async () => {
    const h = harness(newOp());
    mockBehaviour.set(k(VM_ID), { send: azureError(429, 'TooManyRequests', 'x', '600') });
    await h.run();
    mockBehaviour.clear();
    await h.resume('a-2');
    expect(mockSent).toEqual([]);
    expect(step(h.db.doc, 'vm').status).toBe('unknown');
  });

  it('failed child (resume of a partial-failed operation) → planned → tried again', async () => {
    const h = harness(newOp());
    mockBehaviour.set(k(OS_ID), { send: azureError(409, 'Conflict') });
    await h.run();
    expect(h.db.doc.state).toBe('partial-failed');
    mockBehaviour.clear();
    await h.resume('a-2');
    expect(step(h.db.doc, 'os-disk').status).toBe('removed');
    expect(h.db.doc.state).toBe('completed');
  });

  it('a failed or completed operation is never run again', async () => {
    const h = harness(newOp({ state: 'failed', open: false }));
    await h.run();
    expect(mockSent).toEqual([]);
    expect(h.repo.write).not.toHaveBeenCalled();
  });
});

// ── the independent review's findings, each pinned (W4a round 1) ──────────────────────────────────────────────

describe('BoxDeleteExecutor — review W4a round 1', () => {
  it('W4A-A1: an auto-delete setting added AFTER the inventory → the VM DELETE is never sent; failed; fence released', async () => {
    const h = harness(newOp());
    mockBehaviour.set(k(VM_ID), { getError: azureError(503, 'ServiceUnavailable'), getErrorTimes: 0 });
    await (h.ex as unknown as { inventory: (...a: unknown[]) => Promise<void> }).inventory(ctx, h.db.doc, ACCOUNT, { orgNonce: NONCE });
    h.db.doc.inventoried = true;
    (mockWorld.get(k(NIC_ID)) as { ipConfigurations: Array<{ publicIPAddress: { deleteOption: string } }> }).ipConfigurations[0].publicIPAddress.deleteOption = 'Delete';
    await h.resume('a-2');
    expect(mockSent).toEqual([]);
    expect(step(h.db.doc, 'vm')).toMatchObject({ status: 'failed', reason: expect.stringMatching(/auto-delete/) });
    expect(h.db.doc.state).toBe('failed');
    expect(h.db.fenceCleared).toBe(true);
  });

  it('W4A-A1: an auto-delete setting on a NIC\'s IP blocks the VM delete itself (Azure applies it when the VM goes)', async () => {
    const h = harness(newOp());
    mockBehaviour.set(k(VM_ID), { send: azureError(503, 'ServiceUnavailable') });
    await h.run(); // nothing sent: uncertain VM step (temporary refusal)
    mockBehaviour.clear();
    (mockWorld.get(k(NIC_ID)) as { ipConfigurations: Array<{ publicIPAddress: { deleteOption: string } }> }).ipConfigurations[0].publicIPAddress.deleteOption = 'Delete';
    await h.resume('a-2');
    expect(mockSent).toEqual([]); // never re-sent past the new setting
    // the earlier DELETE was uncertain, so the step is not called a failure — it stays unknown, with the reason
    expect(step(h.db.doc, 'vm')).toMatchObject({ status: 'unknown', reason: expect.stringMatching(/auto-delete/) });
  });

  it('W4A-A1: a NIC retried after a failure is re-checked for auto-delete settings before it is sent again', async () => {
    const h = harness(newOp());
    mockBehaviour.set(k(NIC_ID), { send: azureError(409, 'Conflict') });
    await h.run();
    expect(step(h.db.doc, 'nic').status).toBe('failed');
    mockBehaviour.clear();
    (mockWorld.get(k(NIC_ID)) as { ipConfigurations: Array<{ publicIPAddress: { deleteOption: string } }> }).ipConfigurations[0].publicIPAddress.deleteOption = 'Delete';
    await h.resume('a-2');
    expect(mockSent).not.toContain(NIC_ID);
    expect(step(h.db.doc, 'nic')).toMatchObject({ status: 'failed', reason: expect.stringMatching(/auto-delete/) });
  });

  it('W4A-A3: a data disk whose create id CHANGED since the inventory is skipped, never deleted', async () => {
    const h = harness(newOp());
    mockBehaviour.set(k(VM_ID), { send: azureError(503, 'ServiceUnavailable') });
    await h.run();
    mockBehaviour.clear();
    (mockWorld.get(k(DATA_ID)) as { tags: Record<string, string> }).tags[TAG.spotCreateId] = 'v-someone-else';
    await h.resume('a-2');
    expect(mockSent).not.toContain(DATA_ID);
    expect(step(h.db.doc, 'data-disk')).toMatchObject({ status: 'skipped', reason: expect.stringMatching(/marker changed/) });
  });

  it('W4A-A3: a NIC without THIS box\'s create id (only an app marker) is not "created with the box" → kept', async () => {
    seedWorld({ nic: { tags: { [TAG.managedBy]: MANAGED_BY_VALUE, [TAG.spotOrg]: NONCE, [TAG.spotCreatedBy]: NONCE } } });
    const { db, run } = harness(newOp());
    await run();
    expect(mockSent).not.toContain(NIC_ID);
    expect(step(db.doc, 'nic')).toMatchObject({ decision: 'skip-for-safety', status: 'skipped' });
  });

  it('W4A-A4: an account bound to ANOTHER subscription is refused before anything is read or written', async () => {
    const h = harness(newOp());
    await expect(h.ex.run(ctx, newOp(), { subscriptionId: 'sub-OTHER' } as never, { orgNonce: NONCE })).rejects.toThrow(/outside the Azure account/);
    expect(h.repo.write).not.toHaveBeenCalled();
    expect(mockSent).toEqual([]);
  });

  it('W4A-A4: the mismatch is refused even when only the app\'s own records remain (no Azure call to catch it)', async () => {
    const vmGone = { kind: 'vm', name: 'box', resourceId: VM_ID, decision: 'delete', status: 'removed', identity: null } as BoxOpStepDoc;
    const stores = [{ kind: 'store-row', decision: 'store', status: 'planned' }, { kind: 'store-audit', decision: 'store', status: 'planned' }] as BoxOpStepDoc[];
    const pending = newOp({ inventoried: true, state: 'unknown', steps: [vmGone, ...stores] });
    const h = harness(pending);
    await expect(h.ex.run(ctx, pending, { subscriptionId: 'sub-OTHER' } as never, { orgNonce: NONCE })).rejects.toThrow(/outside the Azure account/);
    expect(h.repo.removeRowAndIdle).not.toHaveBeenCalled();
    expect(h.repo.write).not.toHaveBeenCalled();
  });

  it('W4A-A4: the Azure wrapper refuses an id outside the account\'s subscription (no read in the wrong place)', async () => {
    const ops = new AzureDeleteOps();
    const foreign = VM_ID.replace(SUB, 'sub-other');
    await expect(ops.readVm({ subscriptionId: SUB } as never, foreign)).rejects.toThrow(/outside the Azure account/);
    await expect(ops.deleteResource({ subscriptionId: SUB } as never, 'vm', foreign, async () => undefined)).rejects.toThrow(/outside/);
    expect(mockSent).toEqual([]);
  });

  it('W4A-A6: a journal failure right after Azure ACCEPTED the delete never records "failed"; Resume settles it', async () => {
    const h = harness(newOp());
    const realWrite = h.repo.write.getMockImplementation()!;
    h.repo.write.mockImplementation(async (c, id, a, set: Record<string, unknown>) => {
      if ((set['steps.0'] as BoxOpStepDoc | undefined)?.status === 'sent') throw new Error('mongo: not primary');
      return realWrite(c, id, a, set);
    });
    await expect(h.run()).rejects.toThrow('not primary');
    expect(step(h.db.doc, 'vm').status).toBe('sending'); // what the journal last knew — never a guessed outcome
    h.repo.write.mockImplementation(realWrite);
    mockWorld.delete(k(VM_ID)); // the accepted DELETE landed
    await h.resume('a-2');
    expect(step(h.db.doc, 'vm').status).toBe('removed');
    expect(mockSent.filter((id) => id === VM_ID)).toHaveLength(1);
  });

  it('W4A-A6: a journal failure on the final "removed" write leaves "sent", never "failed"', async () => {
    const h = harness(newOp());
    const realWrite = h.repo.write.getMockImplementation()!;
    h.repo.write.mockImplementation(async (c, id, a, set: Record<string, unknown>) => {
      if ((set['steps.0'] as BoxOpStepDoc | undefined)?.status === 'removed') throw new Error('mongo: write conflict');
      return realWrite(c, id, a, set);
    });
    await expect(h.run()).rejects.toThrow('write conflict');
    expect(step(h.db.doc, 'vm').status).toBe('sent');
  });

  it('W4A-A7: a failed operation is closed and its fence released in ONE call (no window between them)', async () => {
    mockBehaviour.set(k(VM_ID), { send: azureError(400, 'OperationNotAllowed') });
    const { db, repo, run } = harness(newOp());
    await run();
    expect(repo.closeFailed).toHaveBeenCalledTimes(1);
    expect(db.fenceCleared).toBe(true);
    expect(repo.write.mock.calls.some((c) => (c[3] as Record<string, unknown>).state === 'failed')).toBe(false);
  });

  it('W4A-R2: a THROTTLED resume keeps the poller and waits for Retry-After — it never falls back to a re-send', async () => {
    const h = harness(newOp());
    mockBehaviour.set(k(VM_ID), { poll: Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }) });
    await h.run();
    mockBehaviour.set(k(VM_ID), { resumePoll: azureError(429, 'TooManyRequests', 'slow down', '120') });
    await h.resume('a-2');
    const vm = step(h.db.doc, 'vm');
    expect(vm).toMatchObject({ status: 'unknown', pollerState: expect.stringContaining(VM_ID) });
    expect(vm.notBefore!.getTime()).toBeGreaterThan(Date.now() + 100_000);
    expect(mockSent.filter((id) => id === VM_ID)).toHaveLength(1); // not re-sent
    h.db.doc.steps[0].notBefore = new Date(Date.now() - 1); // the wait is over
    mockBehaviour.clear();
    await h.resume('a-3');
    expect(mockResumed).toEqual([VM_ID, VM_ID]);
    expect(mockSent.filter((id) => id === VM_ID)).toHaveLength(1);
    expect(step(h.db.doc, 'vm').status).toBe('removed');
  });

  it('W4A-N1: after a terminal failure, a retry that Azure definitively refuses is a FAILURE, not "may still land"', async () => {
    const h = harness(newOp());
    mockBehaviour.set(k(NIC_ID), { poll: new Error('The long-running operation has failed. Conflict. busy') });
    await h.run();
    expect(step(h.db.doc, 'nic')).toMatchObject({ status: 'failed', uncertainSince: null });
    mockBehaviour.set(k(NIC_ID), { send: azureError(403, 'AuthorizationFailed') });
    await h.resume('a-2');
    expect(step(h.db.doc, 'nic')).toMatchObject({ status: 'failed', lastMaterial: expect.objectContaining({ status: 403 }) });
    expect(h.db.doc.state).toBe('partial-failed');
  });

  it('W4A-R3-A1: repeated throttled resumes with no Retry-After still settle by a READ-ONLY look (gone → removed)', async () => {
    const h = harness(newOp());
    mockBehaviour.set(k(VM_ID), { poll: Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }) });
    await h.run();
    mockBehaviour.set(k(VM_ID), { resumePoll: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) });
    mockWorld.delete(k(VM_ID)); // the DELETE landed; the status address just keeps failing
    await h.resume('a-2');
    expect(step(h.db.doc, 'vm')).toMatchObject({ status: 'removed', pollerState: null });
    expect(mockSent.filter((id) => id === VM_ID)).toHaveLength(1); // the look sent nothing
  });

  it('W4A-R3-A1: a throttled resume whose look finds the VM still there keeps the poller and sends nothing', async () => {
    const h = harness(newOp());
    mockBehaviour.set(k(VM_ID), { poll: Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }) });
    await h.run();
    mockBehaviour.set(k(VM_ID), { resumePoll: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) });
    await h.resume('a-2');
    expect(step(h.db.doc, 'vm')).toMatchObject({ status: 'unknown', pollerState: expect.stringContaining(VM_ID) });
    expect(mockSent.filter((id) => id === VM_ID)).toHaveLength(1);
  });

  it('W4A-R3-A2: a RE-send that ends unsuccessfully does not settle the EARLIER uncertain DELETE — unknown, fenced', async () => {
    const h = harness(newOp());
    mockBehaviour.set(k(VM_ID), { send: azureError(503, 'ServiceUnavailable') }); // DELETE A: may or may not have landed
    await h.run();
    const since = step(h.db.doc, 'vm').uncertainSince;
    mockBehaviour.set(k(VM_ID), { poll: new Error('The long-running operation has failed. Conflict. busy') }); // DELETE B ends badly
    await h.resume('a-2');
    expect(step(h.db.doc, 'vm')).toMatchObject({ status: 'unknown', uncertainSince: since, lastMaterial: expect.objectContaining({ code: 'Conflict' }) });
    expect(h.db.doc.state).toBe('unknown');
    expect(h.db.fenceCleared).toBe(false);
  });

  it('W4A-R3-A3: a marker changed on the SAME VM while a DELETE is uncertain → unknown (never skipped), fence kept', async () => {
    const h = harness(newOp());
    mockBehaviour.set(k(VM_ID), { send: azureError(503, 'ServiceUnavailable') });
    await h.run();
    mockBehaviour.clear();
    (mockWorld.get(k(VM_ID)) as { tags: Record<string, string> }).tags[TAG.spotCreatedBy] = 'someone-else';
    await h.resume('a-2');
    expect(mockSent).toEqual([]);
    expect(step(h.db.doc, 'vm')).toMatchObject({ status: 'unknown', reason: expect.stringMatching(/marker changed/) });
    expect(h.db.doc.state).toBe('unknown');
    expect(h.db.fenceCleared).toBe(false);
  });

  it('W4A-R3 sweep: an unreadable instance id is not proof of replacement — with a DELETE uncertain it stays unknown', async () => {
    const h = harness(newOp());
    mockBehaviour.set(k(VM_ID), { send: azureError(503, 'ServiceUnavailable') });
    await h.run();
    mockBehaviour.clear();
    (mockWorld.get(k(VM_ID)) as Record<string, unknown>).vmId = undefined;
    await h.resume('a-2');
    expect(mockSent).toEqual([]);
    expect(step(h.db.doc, 'vm').status).toBe('unknown');
    expect(h.db.fenceCleared).toBe(false);
  });

  it('W4A-R4-A2: a VM proven REPLACED settles even when its new NIC cannot be read (identity first)', async () => {
    const h = harness(newOp());
    mockBehaviour.set(k(VM_ID), { send: azureError(503, 'ServiceUnavailable') });
    await h.run();
    mockBehaviour.clear();
    (mockWorld.get(k(VM_ID)) as Record<string, unknown>).vmId = 'vm-B';
    mockBehaviour.set(k(NIC_ID), { getError: azureError(403, 'AuthorizationFailed') });
    await h.resume('a-2');
    expect(step(h.db.doc, 'vm')).toMatchObject({ status: 'skipped', reason: expect.stringMatching(/replaced/) });
    expect(mockSent).toEqual([]);
  });

  it('W4A-R4-A2: when the auto-delete settings cannot be read, nothing is sent (unknown)', async () => {
    const h = harness(newOp());
    mockBehaviour.set(k(VM_ID), { send: azureError(503, 'ServiceUnavailable') });
    await h.run();
    mockBehaviour.clear();
    mockBehaviour.set(k(NIC_ID), { getError: azureError(403, 'AuthorizationFailed') });
    await h.resume('a-2');
    expect(mockSent).toEqual([]);
    expect(step(h.db.doc, 'vm').status).toBe('unknown');
  });

  it('W4A-R4-A3: a READ that failed before anything was sent is not uncertainty — a later definitive refusal is a failure', async () => {
    const h = harness(newOp());
    await (h.ex as unknown as { inventory: (...a: unknown[]) => Promise<void> }).inventory(ctx, h.db.doc, ACCOUNT, { orgNonce: NONCE });
    h.db.doc.inventoried = true;
    mockBehaviour.set(k(VM_ID), { getError: azureError(503, 'ServiceUnavailable') });
    await h.resume('a-2');
    expect(step(h.db.doc, 'vm')).toMatchObject({ status: 'unknown', uncertainSince: null });
    mockBehaviour.set(k(VM_ID), { send: azureError(403, 'AuthorizationFailed') });
    await h.resume('a-3');
    expect(step(h.db.doc, 'vm')).toMatchObject({ status: 'failed', lastMaterial: expect.objectContaining({ status: 403 }) });
    expect(h.db.doc.state).toBe('failed');
    expect(h.db.fenceCleared).toBe(true);
  });

  it('W4A-R5-A1: the auto-delete check never re-reads the target — a replacement cannot slip in between the checks', async () => {
    const h = harness(newOp());
    mockBehaviour.set(k(VM_ID), { send: azureError(503, 'ServiceUnavailable') });
    await h.run();
    mockBehaviour.clear();
    // from the 2nd read of the VM on, Azure returns an unowned replacement B
    let vmReads = 0;
    const original = mockWorld.get(k(VM_ID))!;
    const replacement = { ...clone(original), vmId: 'vm-B', tags: { [TAG.managedBy]: MANAGED_BY_VALUE } };
    Object.defineProperty(mockWorld, 'get', { configurable: true, value: (key: string) => (key === k(VM_ID) && ++vmReads > 1 ? replacement : Map.prototype.get.call(mockWorld, key)) });
    try {
      await h.resume('a-2');
    } finally {
      delete (mockWorld as unknown as { get?: unknown }).get;
    }
    // ONE snapshot judged identity, markers AND the auto-delete settings before the DELETE went out; the old code read
    // the VM again for the settings and would have sent the DELETE with the unowned replacement B in front of it
    expect(vmReads).toBe(1);
    expect(mockSent[0]).toBe(VM_ID);
  });

  it('W4A-A8: a NIC Azure reports as Deleting is watched, not re-sent', async () => {
    const h = harness(newOp());
    mockBehaviour.set(k(VM_ID), { send: azureError(503, 'ServiceUnavailable') });
    await h.run();
    mockBehaviour.clear();
    (mockWorld.get(k(NIC_ID)) as Record<string, unknown>).provisioningState = 'Deleting';
    mockBehaviour.set(k(NIC_ID), { deletingFor: 1 });
    await h.resume('a-2');
    expect(mockSent).not.toContain(NIC_ID);
    expect(step(h.db.doc, 'nic').status).toBe('removed');
  });
});

// ── AC5 ──────────────────────────────────────────────────────────────────────────────────────────────────────

describe('BoxDeleteExecutor — later steps fail independently (AC5)', () => {
  it('a NIC that cannot be deleted: its IP and NSG are not tried, the disks still go; partial-failed names them', async () => {
    mockBehaviour.set(k(NIC_ID), { send: azureError(409, 'InUseNetworkInterfaceCannotBeDeleted') });
    const { db, run } = harness(newOp());
    const done = await run();
    expect(mockSent).toEqual([VM_ID, OS_ID, DATA_ID]);
    expect(step(db.doc, 'public-ip')).toMatchObject({ status: 'failed', reason: expect.stringMatching(/network card/) });
    expect(step(db.doc, 'nsg').status).toBe('failed');
    expect(db.doc.state).toBe('partial-failed');
    expect(step(db.doc, 'store-row').status).toBe('done'); // the VM is gone, so the box record goes regardless
    expect(toBoxOperationV1(done, false)).toMatchObject({ allowed: { resume: true, acknowledge: true } });
  });

  it('a failed row removal keeps the row fenced: partial-failed, no fence cleared, Acknowledge refused until Resume', async () => {
    const h = harness(newOp());
    h.db.removeError = new Error('mongo down');
    const done = await h.run();
    expect(step(h.db.doc, 'store-row')).toMatchObject({ status: 'failed', category: 'database' });
    expect(h.db.doc.state).toBe('partial-failed');
    expect(h.repo.closeFailed).not.toHaveBeenCalled();
    expect(toBoxOperationV1(done, false).allowed.acknowledge).toBe(false);
    h.db.removeError = null;
    await h.resume('a-2');
    expect(step(h.db.doc, 'store-row').status).toBe('done');
    expect(h.db.doc.state).toBe('completed');
  });

  it('a row that now belongs to a replacement VM is kept (skipped), never removed', async () => {
    const h = harness(newOp());
    h.db.removeResult = 'replaced';
    await h.run();
    expect(step(h.db.doc, 'store-row')).toMatchObject({ status: 'skipped', reason: expect.stringMatching(/replacement VM/) });
    expect(h.db.doc.state).toBe('completed');
    expect(h.registry.removeOnBoxDelete).not.toHaveBeenCalled(); // the registry record belongs to the replacement too
  });
});

// ── the registry document goes with the box (design §13.3 "Retention", §13.11; V21) ─────────────────────────────

describe('BoxDeleteExecutor — the registry record is removed when the delete completes (V21)', () => {
  it('a completed delete removes the vm_claims document of THIS VM address, bound to the deleted VM\'s instance id, in the store-row step', async () => {
    const h = harness(newOp());
    await h.run();
    expect(h.db.doc.state).toBe('completed');
    expect(h.registry.removeOnBoxDelete).toHaveBeenCalledTimes(1);
    expect(h.registry.removeOnBoxDelete).toHaveBeenCalledWith(ctx, VM_ID.toLowerCase(), 'vm-guid-1');
    expect(step(h.db.doc, 'store-row').status).toBe('done');
    // never before the VM is confirmed gone: the registry call comes after the VM's DELETE was sent
    expect(mockSent[0]).toBe(VM_ID);
  });

  it('the registry call is never made when the VM step did not remove the VM (nothing after a failed VM step runs)', async () => {
    seedWorld({ vm: { vmId: 'another-guid' } }); // a VM replaced since acceptance → failed, nothing deleted
    const h = harness(newOp());
    await h.run();
    expect(h.db.doc.state).toBe('failed');
    expect(h.registry.removeOnBoxDelete).not.toHaveBeenCalled();
  });

  it('a registry document an ownership operation is working on is kept: a warning, the step still completes, nothing new is audited', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      const h = harness(newOp());
      h.db.registryResult = 'kept-op';
      await h.run();
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/registry document .* left in place/));
      expect(step(h.db.doc, 'store-row').status).toBe('done');
      expect(h.db.doc.state).toBe('completed');
      expect(h.audit.append).toHaveBeenCalledTimes(1); // only the delete's own result row
    } finally { warn.mockRestore(); }
  });

  it('a registry failure fails the step as `database` (Resume finishes it); the re-run removes the record and completes', async () => {
    const h = harness(newOp());
    h.db.registryError = new Error('mongo down');
    const done = await h.run();
    expect(step(h.db.doc, 'store-row')).toMatchObject({ status: 'failed', category: 'database' });
    expect(h.db.doc.state).toBe('partial-failed');
    expect(h.repo.closeFailed).not.toHaveBeenCalled();
    expect(toBoxOperationV1(done, false).allowed).toMatchObject({ resume: true, acknowledge: false });
    h.db.registryError = null;
    await h.resume('a-2');
    expect(step(h.db.doc, 'store-row').status).toBe('done');
    expect(h.db.doc.state).toBe('completed');
    expect(h.registry.removeOnBoxDelete).toHaveBeenCalledTimes(2); // idempotent: the step re-ran
  });

  it('a VM that was already gone at inventory still has its record removed, bound by the instance id the operation recorded at acceptance', async () => {
    mockWorld.delete(k(VM_ID));
    const h = harness(newOp());
    await h.run();
    expect(h.registry.removeOnBoxDelete).toHaveBeenCalledWith(ctx, VM_ID.toLowerCase(), 'vm-guid-1');
  });
});

// ── the attempt token ───────────────────────────────────────────────────────────────────────────────────────

describe('BoxDeleteExecutor — a replaced attempt stops without writing', () => {
  it('when another attempt claims the operation mid-run, this one stops at its next write', async () => {
    const h = harness(newOp());
    // the VM delete is accepted; while it is being polled, a newer attempt claims the operation
    mockBehaviour.set(k(VM_ID), {});
    const realWrite = h.repo.write.getMockImplementation()!;
    let writes = 0;
    h.repo.write.mockImplementation(async (c, id, attempt, set) => {
      if (++writes === 4) h.db.doc.owner.attempt = 'a-newer';
      return realWrite(c, id, attempt, set);
    });
    await expect(h.run()).resolves.toBeDefined();
    expect(h.db.doc.owner.attempt).toBe('a-newer');
    expect(mockSent).toEqual([VM_ID]); // nothing after the takeover was sent by the stale attempt
  });
});

// ── pure rules ─────────────────────────────────────────────────────────────────────────────────────────────

describe('aggregate and helpers', () => {
  const s = (kind: BoxOpStepDoc['kind'], status: BoxOpStepDoc['status']) => ({ kind, status } as BoxOpStepDoc);
  it('applies the B4 order: failed (VM failed/skipped) → unknown → partial-failed → completed', () => {
    expect(aggregate([s('vm', 'failed'), s('nic', 'unknown')])).toBe('failed');
    expect(aggregate([s('vm', 'skipped')])).toBe('failed');
    expect(aggregate([])).toBe('failed');
    expect(aggregate([s('vm', 'removed'), s('nic', 'failed'), s('nsg', 'sent')])).toBe('unknown');
    expect(aggregate([s('vm', 'removed'), s('nic', 'failed'), s('store-row', 'done')])).toBe('partial-failed');
    expect(aggregate([s('vm', 'removed'), s('data-disk', 'kept'), s('nic', 'skipped'), s('store-row', 'done')])).toBe('completed');
  });
  it('permanent failures stop the automatic retry; temporary ones do not', () => {
    const m = (status: number | null, code: string | null) => ({ category: 'x', status, code, at: new Date() });
    expect(isPermanentFailure(m(403, 'AuthorizationFailed'))).toBe(true);
    expect(isPermanentFailure(m(409, 'ScopeLocked'))).toBe(true);
    expect(isPermanentFailure(m(400, 'InvalidParameter'))).toBe(true);
    expect(isPermanentFailure(m(429, 'TooManyRequests'))).toBe(false);
    expect(isPermanentFailure(m(null, null))).toBe(false);
    expect(isPermanentFailure(null)).toBe(false);
  });
  it('toBoxOperationV1: Cancel only while nothing may have reached Azure; nothing while an attempt runs', () => {
    const op = newOp({ state: 'unknown', inventoried: true, steps: [{ ...s('vm', 'unknown'), uncertainSince: null } as BoxOpStepDoc] });
    expect(toBoxOperationV1(op, false).allowed).toEqual({ resume: true, cancel: true, acknowledge: false });
    op.steps[0].uncertainSince = new Date();
    expect(toBoxOperationV1(op, false).allowed.cancel).toBe(false);
    expect(toBoxOperationV1(op, true).allowed).toEqual({ resume: false, cancel: false, acknowledge: false });
  });
  it('toBoxOperationV1 (W6 review B7-N1): the summary offers Resume only when Resume is allowed', () => {
    const steps = () => [s('vm', 'removed'), { ...s('nic', 'failed'), name: 'box-nic' } as BoxOpStepDoc, s('store-row', 'done')];
    const partial = newOp({ state: 'partial-failed', inventoried: true, steps: steps() });
    expect(toBoxOperationV1(partial, false).summary).toMatch(/Resume tries again/);
    // acknowledged: closed, no recovery action — the text must not point at a button that is not there
    const acked = toBoxOperationV1({ ...newOp({ state: 'partial-failed', inventoried: true, steps: steps() }), acknowledged: true, open: false }, false);
    expect(acked.allowed.resume).toBe(false);
    expect(acked.summary).not.toMatch(/Resume/);
    expect(acked.summary).toMatch(/you accepted these leftovers/i);
    // an attempt running now: no Resume offered, and the text says a try is running
    const running = toBoxOperationV1(newOp({ state: 'unknown', inventoried: true, steps: [{ ...s('vm', 'unknown'), uncertainSince: null } as BoxOpStepDoc] }), true);
    expect(running.summary).not.toMatch(/Resume/);
    expect(running.summary).toMatch(/a try is running now/i);
  });
});
