import { Test } from '@nestjs/testing';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { MongoService } from '../src/mongo/mongo.service';
import { OrgStore } from '../src/org/org-store';
import { AzureDeleteOps, type NicInventory, type ResourceInventory, type VmInventory } from '../src/azure/azure-delete-ops.service';
import { AzureLockService } from '../src/azure/azure-lock.service';
import { MANAGED_BY_VALUE, TAG } from '../src/azure/vm-tags';
import { MtVmProvisioner, CreateTimeoutError } from '../src/org/mt-vms/mt-vm-provisioner';
import type { CreateProgressPort } from '../src/org/mt-box-templates/create-journey.service';
import { BoxStorageReader, KeptDiskReader } from '../src/org/mt-box-templates/box-storage.reader';
import type { CreateResourceKind } from '../src/org/mt-box-templates/box-template.types';
import { assertMongoIfRequired } from './mongo-guard';
import { FakeKept, FakeStorage, type Actor, type Booted } from './box-templates-harness';

/**
 * Shared bootstrap for the WIRED box-template suites (REQ-BOX-TEMPLATE T4): the real `AppModule` — the template module is now
 * imported by it, nothing is mounted beside it — with every Azure edge replaced by an in-memory fake, so the REAL create path,
 * the REAL delete path, the REAL reaper and the REAL journal run against real Mongo and nothing reaches Azure:
 *
 *  - `AzureDeleteOps` (the one class every Azure READ and the executor's deletes go through) → `FakeAzure`, a tiny Azure with
 *    real semantics where they matter: a resource exists or it does not, a delete removes it;
 *  - `MtVmProvisioner` → `FakeProvisioner`, which follows the provisioner's journal protocol (intend → write → verify, and the
 *    awaited compensation deletes) over `FakeAzure`, with a failure injectable at any checkpoint of any resource;
 *  - `AzureLockService` → no lock.
 *
 * R5/R6: no real VM is created and no money is spent. The live gates are switched on only INSIDE a test that needs the live
 * branch of the SERVICE (a kept disk), and only because the provisioner they would reach is this fake.
 */
export const SUB = '11111111-1111-1111-1111-111111111111';
export const RG = 'rg-test';
export const armId = (provider: string, type: string, name: string) => `/subscriptions/${SUB}/resourceGroups/${RG}/providers/${provider}/${type}/${name}`;
export const vmArm = (name: string) => armId('Microsoft.Compute', 'virtualMachines', name);
export const diskArm = (name: string) => armId('Microsoft.Compute', 'disks', name);

export type Resource = { kind: CreateResourceKind | 'disk'; id: string; inv: ResourceInventory | VmInventory | NicInventory };

/** An in-memory Azure. Reads see exactly what the fake provisioner / the test has put there; a delete removes. */
export class FakeAzure {
  private readonly things = new Map<string, Resource>();
  readonly deleted: string[] = [];
  readonly reads: string[] = [];
  /** ids whose DELETE the fake refuses (the resource stays) */
  readonly stuck = new Set<string>();
  /** ids whose READ throws (Azure unreachable) */
  readonly unreadable = new Set<string>();
  private key = (id: string) => id.toLowerCase();

  put(r: Resource): void { this.things.set(this.key(r.id), r); }
  has(id: string): boolean { return this.things.has(this.key(id)); }
  remove(id: string): void { this.things.delete(this.key(id)); }
  get(id: string): Resource | undefined { return this.things.get(this.key(id)); }
  /** A VM went away: every disk attached to it is unattached again, still there. */
  detachAllFrom(vmId: string): void {
    for (const t of this.things.values()) {
      const inv = t.inv as ResourceInventory;
      if (t.kind === 'disk' && (inv.attachedTo ?? '').toLowerCase() === vmId.toLowerCase()) { inv.attachedTo = null; inv.diskState = 'Unattached'; }
    }
  }
  clear(): void { this.things.clear(); this.deleted.length = 0; this.reads.length = 0; this.stuck.clear(); this.unreadable.clear(); }

  private read<T>(id: string): T | null {
    this.reads.push(id);
    if (this.unreadable.has(this.key(id))) throw new Error('azure unreachable');
    return (this.things.get(this.key(id))?.inv as T | undefined) ?? null;
  }
  async readVm(_account: unknown, id: string): Promise<VmInventory | null> { return this.read<VmInventory>(id); }
  async readNic(_account: unknown, id: string): Promise<NicInventory | null> { return this.read<NicInventory>(id); }
  async readResource(_account: unknown, _kind: string, id: string): Promise<ResourceInventory | null> { return this.read<ResourceInventory>(id); }
  async listDisksInGroup(_account: unknown, rg: string): Promise<ResourceInventory[]> {
    return [...this.things.values()].filter((t) => t.kind === 'disk' && t.id.toLowerCase().includes(`/resourcegroups/${rg.toLowerCase()}/`)).map((t) => t.inv as ResourceInventory);
  }
  async deleteResource(_account: unknown, _kind: string, id: string, accepted: (poller: string | null) => Promise<void>): Promise<void> {
    if (this.stuck.has(this.key(id))) throw Object.assign(new Error('delete refused'), { phase: 'send' });
    await accepted(null);
    this.deleted.push(id);
    this.remove(id);
  }
  async resumeDelete(_account: unknown, _kind: string, id: string): Promise<void> {
    this.deleted.push(id);
    this.remove(id);
  }
}

/** A disk the app created and kept (unattached), as `isKept` reads it. */
export const keptDiskInv = (name: string, nonce: string, over: Partial<ResourceInventory> = {}): ResourceInventory => ({
  id: diskArm(name), name, instanceId: `uid-${name}`, tags: { [TAG.managedBy]: MANAGED_BY_VALUE, [TAG.spotOrg]: nonce, [TAG.spotCreatedBy]: nonce },
  provisioningState: 'Succeeded', attachedTo: null, diskState: 'Unattached', sizeGiB: 64, sku: 'Premium_LRS', location: 'eastus', zones: [], ...over,
});

export interface Fail {
  /** which resource's step breaks */
  key: CreateResourceKind;
  /** `intent`: after the intent was journaled, before the write · `write`: after the write was accepted, before it was read back · `verify`: after the read-back */
  at: 'intent' | 'write' | 'verify';
  /** `timeout` raises the create timeout (no compensation) instead of an ordinary failure */
  as?: 'error' | 'timeout' | 'preflight';
}

export const ORDER: CreateResourceKind[] = ['nsg', 'nic', 'public-ip', 'os-disk', 'vm', 'data-disk'];

/** The scriptable provisioner. `fail` = break a step; `block` = park the create until released (a slow Azure). */
export class FakeProvisioner {
  fail: Fail | null = null;
  /** resources whose compensation delete FAILS (they stay in Azure, no evidence is recorded) */
  stuckOnCompensate = new Set<CreateResourceKind>();
  block: Promise<void> | null = null;
  calls = 0;
  lastSpec: Record<string, unknown> | null = null;

  constructor(private readonly azure: FakeAzure) {}

  async provision(
    _ctx: unknown, account: { spOrgNonce: string }, spec: Record<string, unknown> & { name: string; publicIp?: boolean; dataDiskGb?: number; existingDataDiskId?: string; existingDataDiskInstanceId?: string; provisionMode?: string },
    id: string, onIdentity?: (i: { createdVmId: string; createdOsDiskId: string | null }) => Promise<void>, progress?: CreateProgressPort,
  ): Promise<string> {
    this.calls += 1;
    this.lastSpec = spec;
    if (this.block) await this.block;
    const name = spec.name;
    // the real provisioner's own double gate: with the live switches off (or provisionMode 'mock') nothing is created or journaled
    const off = MtVmProvisioner.liveGateOffReason();
    if (!MtVmProvisioner.resolveLiveDecision(spec.provisionMode as 'mock' | 'live' | undefined, off === null, off).live) {
      return `/subscriptions/mock/resourceGroups/spot-rg/providers/Microsoft.Compute/virtualMachines/${id}`;
    }
    const publicIp = spec.publicIp !== false;
    if (this.fail?.as === 'preflight' && this.fail.at === 'intent' && this.fail.key === 'nsg') {
      // rejected before the first Azure write: nothing was intended, nothing exists (the provisioner's own 400s)
      const { BadRequestException } = await import('@nestjs/common');
      throw new BadRequestException('no-granted-scope: this account has no granted resource group');
    }
    const wanted: Array<{ key: CreateResourceKind; resName: string; arm: string | null }> = [];
    if (publicIp) wanted.push({ key: 'nsg', resName: `${name}-nsg`, arm: armId('Microsoft.Network', 'networkSecurityGroups', `${name}-nsg`) });
    wanted.push({ key: 'nic', resName: `${name}-nic`, arm: armId('Microsoft.Network', 'networkInterfaces', `${name}-nic`) });
    if (publicIp) wanted.push({ key: 'public-ip', resName: `${name}-ip`, arm: armId('Microsoft.Network', 'publicIPAddresses', `${name}-ip`) });
    wanted.push({ key: 'os-disk', resName: `${name}-osdisk`, arm: diskArm(`${name}-osdisk`) });
    wanted.push({ key: 'vm', resName: name, arm: vmArm(name) });
    const created: typeof wanted = [];
    const stop = (key: CreateResourceKind, at: Fail['at']) => {
      if (this.fail && this.fail.key === key && this.fail.at === at) {
        if (this.fail.as === 'timeout') throw new CreateTimeoutError();
        throw new Error(`injected failure at ${key}/${at}`);
      }
    };
    try {
      for (const w of wanted) {
        await progress?.intend(w.key, w.resName, w.arm);
        stop(w.key, 'intent');
        this.materialize(w, name, account.spOrgNonce);
        created.push(w);
        stop(w.key, 'write');
        if (w.key === 'vm') await onIdentity?.({ createdVmId: `vmguid-${name}`, createdOsDiskId: `uid-${name}-osdisk` });
        await progress?.verified(w.key, w.key === 'vm' ? `vmguid-${name}` : null);
        stop(w.key, 'verify');
      }
      if (spec.existingDataDiskId) {
        // a kept disk is attached, never created (so never "intended"). `write` = the attach fails; `verify` = it lands but the
        // read-back does not show it, so it stays unverified; otherwise it is verified.
        const vm = this.azure.get(vmArm(name))?.inv as VmInventory;
        const kept = this.azure.get(spec.existingDataDiskId);
        stop('data-disk', 'write');
        if (kept) {
          vm.dataDisks.push({ id: spec.existingDataDiskId, name: 'kept', lun: 0, deleteOption: 'Detach' });
          (kept.inv as ResourceInventory).attachedTo = vmArm(name);
          (kept.inv as ResourceInventory).diskState = 'Attached';
          if (!(this.fail?.key === 'data-disk' && this.fail.at === 'verify')) await progress?.verified('data-disk', spec.existingDataDiskInstanceId ?? null);
        }
      } else if ((spec.dataDiskGb ?? 0) > 0) {
        await progress?.intend('data-disk', `${name}-data-*`, null);
        stop('data-disk', 'intent');
        const vm = this.azure.get(vmArm(name))?.inv as VmInventory;
        vm.dataDisks.push({ id: diskArm(`${name}-data-0-abcd`), name: `${name}-data-0-abcd`, lun: 0, deleteOption: null });
        stop('data-disk', 'write');
        await progress?.verified('data-disk', null);
      }
      return vmArm(name);
    } catch (err) {
      if (!(err instanceof CreateTimeoutError)) await this.compensate(created.reverse(), progress);
      throw err;
    }
  }

  private async compensate(created: Array<{ key: CreateResourceKind; resName: string; arm: string | null }>, progress?: CreateProgressPort): Promise<void> {
    // the real compensation order: vm, os disk, nic, ip, nsg
    const order: CreateResourceKind[] = ['vm', 'os-disk', 'nic', 'public-ip', 'nsg'];
    for (const key of order) {
      const c = created.find((x) => x.key === key);
      if (!c) continue;
      if (this.stuckOnCompensate.has(key)) continue; // the delete fails: the resource stays, nothing is recorded
      if (c.arm) {
        this.azure.remove(c.arm);
        // deleting the VM only DETACHES a kept disk (deleteOption Detach) — it is never deleted by a create's compensation
        if (key === 'vm') this.azure.detachAllFrom(c.arm);
      }
      await progress?.deleted(key, c.resName);
    }
  }

  private materialize(w: { key: CreateResourceKind; resName: string; arm: string | null }, vmName: string, nonce: string): void {
    if (!w.arm) return;
    const tags = { [TAG.managedBy]: MANAGED_BY_VALUE, [TAG.spotOrg]: nonce };
    if (w.key === 'vm') {
      this.azure.put({ kind: 'vm', id: w.arm, inv: { id: w.arm, name: vmName, vmId: `vmguid-${vmName}`, location: 'eastus', zones: [], tags, provisioningState: 'Succeeded', osDisk: null, dataDisks: [], nics: [] } });
    } else if (w.key === 'nic') {
      this.azure.put({ kind: 'nic', id: w.arm, inv: { id: w.arm, name: w.resName, instanceId: 'nicguid', tags, provisioningState: 'Succeeded', nsgId: null, ipConfigs: [] } });
    } else {
      this.azure.put({ kind: w.key, id: w.arm, inv: { id: w.arm, name: w.resName, instanceId: `uid-${w.resName}`, tags, provisioningState: 'Succeeded', attachedTo: null, diskState: null, sizeGiB: 64, sku: null, location: 'eastus', zones: [] } });
    }
  }
}

export interface Wired extends Booted {
  azure: FakeAzure;
  provisioner: FakeProvisioner;
}

export async function bootWired(): Promise<Wired> {
  const storage = new FakeStorage();
  const kept = new FakeKept();
  const azure = new FakeAzure();
  const provisioner = new FakeProvisioner(azure);
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(BoxStorageReader).useValue(storage)
    .overrideProvider(KeptDiskReader).useValue(kept)
    .overrideProvider(AzureDeleteOps).useValue(azure)
    .overrideProvider(MtVmProvisioner).useValue(provisioner)
    .overrideProvider(AzureLockService).useValue({ getEffectiveLock: async () => ({ level: 'none', names: [] }) })
    .compile();
  const app = moduleRef.createNestApplication();
  configureApp(app);
  await app.init();
  const mongo = app.get(MongoService);
  const mongoOn = mongo.isConnected();
  assertMongoIfRequired(mongoOn);
  if (mongoOn) {
    await mongo.tenantDbForOrgStore().dropDatabase();
    await mongo.reconcileRegistryIndexes();
  }
  return { app, moduleRef, mongo, mongoOn, storage, kept, store: app.get(OrgStore), azure, provisioner };
}

export const ACCOUNT_BODY = {
  name: 'azure-1', subscriptionId: SUB, azureTenantId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
  clientId: '99999999-8888-7777-6666-555555555555', clientSecret: 'sek', secretExpiresAt: '2030-01-01T00:00:00.000Z',
};

/** Register an Azure account in the org through the API and grant it the test resource group; returns its id and nonce. */
export async function addAccount(b: Wired, a: Actor): Promise<{ id: string; nonce: string }> {
  const id = (await a.agent.post('/api/mt/accounts').set('x-csrf-token', a.csrf).send(ACCOUNT_BODY).expect(201)).body.id as string;
  await b.store.for(a.orgId).collection('accounts').updateOne({ _id: id } as never, { $set: { scopeRg: RG } } as never);
  const doc = (await b.store.for(a.orgId).collection('accounts').findOne({ _id: id } as never)) as unknown as { spOrgNonce: string };
  return { id, nonce: doc.spOrgNonce };
}

let n = 0;
export const uuid = (): string => `3f2b8c1e-4d5a-4b6c-8d7e-${String(Date.now() % 1e6).padStart(6, '0')}${String(++n).padStart(6, '0')}`;
export const liveOn = () => { process.env.SPOT_ALLOW_LIVE_CREATE = '1'; process.env.ALLOW_LIVE_VM_CREATE = 'true'; };
export const liveOff = () => { delete process.env.SPOT_ALLOW_LIVE_CREATE; delete process.env.ALLOW_LIVE_VM_CREATE; };
