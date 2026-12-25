import { deploymentScheduleTz, resolveScheduleTz } from '../../reconcile-shared/schedule-tz';
import { LedgerToken } from '../ownership/ownership-ledger';
import { SafeAzureError } from '../../azure/azure-error';
import { OutOfGrantScopeError } from '../capabilities/grant-scope';
import { BadRequestException, ConflictException, ForbiddenException, HttpException, NotFoundException } from '@nestjs/common';
import { MtVmOpsService } from './mt-vmops.service';
import { RunCommandThrottle } from './run-command-throttle';
import type { OrgContext } from '../org.service';
import type { ManagedBoxV1, PowerControlV1, ProviderSeamFactory } from '../../providers/provider-seam';
import { armIdToLocator } from '../../providers/azure/azure-locator';
import { AzurePowerControl } from '../../providers/azure/azure-power-control';
import { AzureComputeService } from '../../azure/azure-compute.service';
import { TAG } from '../../azure/vm-tags';
import { LiveTagWriteGatedError } from '../../azure/live-tag-write-gate';
import { OboService } from '../../auth/obo/obo.service';
import { OboError } from '../../auth/obo/obo-exchange.port';
import { DelegatedTokenCache, ARM_DELEGATED_SCOPE } from '../../auth/obo/delegated-token-cache.service';
import { makeDelegatedUserCredential } from '../../auth/obo/delegated-credential';
import { OwnershipOperationsService } from '../ownership/ownership-operations.service';
import { OwnershipWriteAnswerError } from '../../azure/ownership-write-token';
import { opsFakeRepo } from '../ownership/__test-support__/ops-fake-repo';
import { randomBytes } from 'node:crypto';
import { MtDomainsService } from '../mt-domains/mt-domains.service';
import { FakeDomainsStore, FakeDomainRegistry, FakeHostRegistryGlobal, FakeResolver, fakeAudit, fakeAccounts, fakeVms } from '../mt-domains/test-fakes';
import { InProcessDomainEvents } from '../mt-domains/domain-events';
import type { BoxAddressPort } from '../mt-domains/box-address.port';
import { updatedInstallationGuard } from '../new-names/test-fakes';

const NONCE = 'n' + 'a'.repeat(24); // valid spOrgNonce format
const ctx: OrgContext = { userId: 'u', orgId: 'oeng', role: 'org-admin', subtreeIds: ['oeng'] };
// A VALID ARM VM id whose subscription EQUALS the account scope (`SUB`) — so the seam fake parses {rg,name} from it
// with the SAME grammar (`armIdToLocator`) the real Azure adapter uses (Step-3 rewire), never trusting a free-form id.
const SUB = 'sub';
const AZ_ID = `/subscriptions/${SUB}/resourceGroups/spot-rg/providers/Microsoft.Compute/virtualMachines/box`;
const VM = { _id: 'v1', accountId: 'a1', azureId: AZ_ID, name: 'box', resourceGroup: 'spot-rg', region: 'eastus' };
const ACCOUNT_REF = { subscriptionId: 'sub', tenantId: 'ten', source: 'sp', spClientId: 'c', spSecret: 's' };
const ACCT = { _id: 'a1', orgId: 'oeng', subscriptionId: SUB, source: 'sp-secret', spOrgNonce: NONCE, azureTenantId: 'tenant-a' };
// The SECRETLESS seam ref the POWER slice mints (`accountRefFromAccountDoc(ctx, ACCT)`) — what the seam forwards to
// the unchanged `compute.casOverrideTag`/`start`/`deallocate` (the credential is minted+attached INSIDE the real
// adapter; here the fake forwards the secretless ref so the characterization pins it). It carries ONLY non-secret
// identity fields — NEVER the encrypted secret (§5.3), unlike the credential-bearing ACCOUNT_REF the HYBRID legs use.
const SEAM_REF = { provider: 'azure', accountScopeId: SUB, orgScopeId: ctx.orgId, accountRecordId: 'a1', azureTenantId: 'tenant-a', azureSpClientId: undefined, azureScopeRg: null, secretExpiresAt: null };
const SNAP = { id: '/sub/x/snapshots/snap-1', name: 'snap-1' };
const DISK = { id: '/subscriptions/sub/resourceGroups/spot-rg/providers/Microsoft.Compute/disks/osdisk', name: 'osdisk', sizeGiB: 64 };

/**
 * The fake provider seam (Step-3 rewire): `forContext(ctx)` returns the same ctx-bound `power` slice the real
 * AzureSeamFactory does, but each POWER method DELEGATES to the test's `compute` spies — so the existing assertions
 * (the live re-gate value + the override-tag/start/deallocate call args) pin the SAME underlying Azure calls through
 * the seam path (the call-equivalence characterization). `getManagedBox` maps the live `ManagedVm` → `ManagedBoxV1`
 * EXACTLY as the Azure adapter does: it parses {rg,name} from the canonical ARM `loc.resourceId` (refusing a
 * malformed id / a contradicting `loc.name`), delegates to `compute.getManagedVm`, and returns `resourceId =
 * vm.azureId` (the LIVE id per BLOCKER #1, NOT the echoed request id). `start`/`stop`/`casOverrideTag` forward to the
 * unchanged `compute.start`/`compute.deallocate`/`compute.casOverrideTag` with the ARM-parsed {rg,name}.
 */
function makeSeams(compute: {
  getManagedVm: jest.Mock; start: jest.Mock; deallocate: jest.Mock; casOverrideTag: jest.Mock; mergeScheduleTags: jest.Mock;
  startAsUser: jest.Mock; stopAsUser: jest.Mock; casOverrideTagAsUser: jest.Mock;
}): ProviderSeamFactory<OrgContext> {
  const power: PowerControlV1 = {
    async getManagedBox(ref, loc): Promise<ManagedBoxV1 | null> {
      const parsed = armIdToLocator(loc.resourceId);
      if (!parsed) throw new Error('Box id is not a well-formed Azure VM resource id');
      if (loc.name && loc.name !== parsed.name) throw new Error('Locator name contradicts the canonical ARM id');
      const vm = await compute.getManagedVm(ref, parsed.resourceGroup, parsed.name);
      if (!vm) return null;
      return {
        resourceId: vm.azureId, // the LIVE box's own id (BLOCKER #1) — NOT the echoed loc.resourceId
        powerState: vm.powerState ?? 'unknown',
        priority: vm.priority === 'spot' ? 'spot' : 'regular',
        rootDeviceType: 'managed-disk',
        tags: vm.tags,
      };
    },
    async start(ref, loc): Promise<void> {
      const parsed = armIdToLocator(loc.resourceId)!;
      await compute.start(ref, parsed.resourceGroup, parsed.name);
    },
    async stop(ref, loc): Promise<void> {
      const parsed = armIdToLocator(loc.resourceId)!; // the seam's `stop` delegates to the unchanged `deallocate`
      await compute.deallocate(ref, parsed.resourceGroup, parsed.name);
    },
    async casOverrideTag(ref, loc, expectActionId, next): Promise<{ written: boolean }> {
      const parsed = armIdToLocator(loc.resourceId)!;
      return compute.casOverrideTag(ref, parsed.resourceGroup, parsed.name, expectActionId, next);
    },
    // Wave 3: the seam's setScheduleTag DELEGATES to the unchanged compute.mergeScheduleTags with the ARM-parsed
    // {rg,name} + the four schedule tag keys (the SAME mapping the real Azure adapter does) — so the assertions pin
    // the merged schedule tags through the seam path, exactly like casOverrideTag pins the override write.
    async setScheduleTag(ref, loc, schedule): Promise<void> {
      const parsed = armIdToLocator(loc.resourceId)!;
      await compute.mergeScheduleTags(ref, parsed.resourceGroup, parsed.name, {
        scheduleEnabled: String(schedule.enabled),
        openUk: schedule.openUk ?? '',
        closeUk: schedule.closeUk ?? '',
        days: schedule.days.join(','),
      });
    },
    // W4 OBO delegated per-user methods — delegate to DISTINCT compute spies so an OBO test can assert the delegated
    // path (startAsUser/casOverrideTagAsUser) fired instead of the workload start/casOverrideTag (the T4 boundary).
    async startAsUser(ref, loc, cred): Promise<void> {
      const parsed = armIdToLocator(loc.resourceId)!;
      await compute.startAsUser(ref, parsed.resourceGroup, parsed.name, cred);
    },
    async stopAsUser(ref, loc, cred): Promise<void> {
      const parsed = armIdToLocator(loc.resourceId)!;
      await compute.stopAsUser(ref, parsed.resourceGroup, parsed.name, cred);
    },
    async casOverrideTagAsUser(ref, loc, cred, expectActionId, next): Promise<{ written: boolean }> {
      const parsed = armIdToLocator(loc.resourceId)!;
      return compute.casOverrideTagAsUser(ref, parsed.resourceGroup, parsed.name, cred, expectActionId, next);
    },
  };
  return {
    forContext: () => ({
      power,
      cost: { managedSliceMtd: jest.fn(), accountTotalMtd: jest.fn(), accountTotalForOrgMtd: jest.fn() },
      identity: { credentialFor: jest.fn(), checkSession: jest.fn() },
      inventory: { listManagedBoxes: jest.fn() },
    }),
  };
}

/** The schedule-zone rule's default test double: the box's tag, else the deployment default (no org layer). */
function defaultVmsServiceStub() {
  return { scheduleTzFor: jest.fn(async (_c: unknown, tags: Record<string, string>) => resolveScheduleTz(tags, deploymentScheduleTz())) };
}

function make(over: { vm?: unknown; account?: unknown; managedTags?: Record<string, string> | null; liveAzureId?: string; livePriority?: string; networkRefs?: unknown; networkPosture?: unknown; obo?: unknown; vmsService?: unknown; doc?: Record<string, unknown> | null; boxAddress?: unknown } = {}) {
  const vms = { get: jest.fn().mockResolvedValue('vm' in over ? over.vm : VM), applyManualIntent: jest.fn() };
  const accounts = { get: jest.fn().mockResolvedValue('account' in over ? over.account : ACCT), stampCapability: jest.fn().mockResolvedValue(undefined) };
  // the POWER slice now mints the SECRETLESS seam ref via `accountRefFromAccountDoc` (NOT creds.toAccountRef); the
  // HYBRID disk/snapshot/network/lifecycle legs still decrypt the credential-bearing AccountRef via `creds`.
  const creds = { toAccountRef: jest.fn().mockReturnValue(ACCOUNT_REF) };
  const disk = {
    listDisks: jest.fn().mockResolvedValue([DISK]),
    growDisk: jest.fn(), createSnapshot: jest.fn(), deleteSnapshot: jest.fn(), detachDisk: jest.fn(), attachDisk: jest.fn(),
    listSnapshots: jest.fn().mockResolvedValue([SNAP]),
    restoreSnapshot: jest.fn().mockResolvedValue('/sub/x/disks/new'),
    deleteDisk: jest.fn(), // cut-over Phase A: delete cascade orphan cleanup
  };
  // the live spotOrg re-gate: getManagedVm returns the VM tagged for THIS account's nonce (gate passes) unless overridden.
  // azureId defaults to the mirrored VM.azureId so the identity-binding check passes (override liveAzureId to break it).
  const tags = 'managedTags' in over ? over.managedTags : { managedBy: 'spot-gatekeeper', spotOrg: NONCE };
  const liveAzureId = 'liveAzureId' in over ? over.liveAzureId : VM.azureId;
  const livePriority = 'livePriority' in over ? over.livePriority : 'spot'; // spot-only gate: default live VM is spot
  const compute = {
    getManagedVm: jest.fn().mockResolvedValue(tags ? { tags, azureId: liveAzureId, priority: livePriority } : null),
    getPrimaryNicId: jest.fn().mockResolvedValue('/sub/x/nics/nic-1'),
    mergeTags: jest.fn(), casOverrideTag: jest.fn().mockResolvedValue({ written: true }), mergeScheduleTags: jest.fn(), start: jest.fn(), deallocate: jest.fn(),
    // W4 OBO delegated per-user spies (the fake seam's *-AsUser delegate here) — distinct from the workload start/casOverrideTag.
    startAsUser: jest.fn(), stopAsUser: jest.fn(), casOverrideTagAsUser: jest.fn().mockResolvedValue({ written: true }),
    resize: jest.fn(), updateMaxPrice: jest.fn(), runCommand: jest.fn().mockResolvedValue({ output: 'ok', exitCode: 0 }), redeploy: jest.fn(), reimage: jest.fn(),
    // cut-over Phase A twins: release (removeTags), delete cascade (getAllNicIds), quota (getVcpuUsage)
    removeTags: jest.fn(),
    // release (design §13.6.3): the RAW live identity + tags + instance id read (default: the VM, managed, instance inst-1)
    getVmIdentityTags: jest.fn().mockResolvedValue({ azureId: liveAzureId, tags, instanceId: 'inst-1' }),
    getAllNicIds: jest.fn().mockResolvedValue(['/sub/x/nics/nic-1']),
    getVcpuUsage: jest.fn().mockResolvedValue([{ family: 'Standard Spot Family', key: 'standardSpotFamily', used: 4, limit: 10 }]),
  };
  // network mock: describe returns posture + refs; the NSG is NIC-scoped + managed by default (gate passes) unless overridden
  const networkRefs = 'networkRefs' in over ? over.networkRefs : { nicRg: 'spot-rg', nicName: 'nic-1', ipConfigName: 'ipc', nsgRg: 'spot-rg', nsgName: 'nsg-1', nsgScope: 'nic', nsgManaged: true, nsgOrgNonce: NONCE, vnetId: '/sub/x/vnet-1', vnetOrgNonce: NONCE };
  const networkPosture = 'networkPosture' in over ? over.networkPosture : { publicIp: null, nsgInbound: [{ name: 'ssh', port: 22, source: '*' }] };
  const network = {
    describe: jest.fn().mockResolvedValue({ network: networkPosture, refs: networkRefs }),
    restrictNsgRule: jest.fn(), attachPublicIp: jest.fn(), detachPublicIp: jest.fn(),
    bastionHostsForVnet: jest.fn().mockResolvedValue({ names: [], searched: { kind: 'subscription' } }), provisionBastionHost: jest.fn().mockResolvedValue('/sub/x/bastions/b1'),
    deletePublicIp: jest.fn(), // cut-over Phase A: delete cascade public-IP cleanup
  };
  const audit = { append: jest.fn(), prepare: jest.fn(), listByVmAzureId: jest.fn().mockResolvedValue([]), lastByActionForVm: jest.fn().mockResolvedValue(null) };
  const seams = makeSeams(compute);
  const throttle = new RunCommandThrottle();
  // Cut-over Phase A twins: the repo also needs remove/markProvisioned/setProjectScalar for clone/project/delete/release.
  const vmsRepo = Object.assign(vms, { remove: jest.fn().mockResolvedValue(true), markProvisioned: jest.fn(), setProjectScalar: jest.fn(), removeInSession: jest.fn().mockResolvedValue(true) });
  const locks = { getEffectiveLock: jest.fn().mockResolvedValue({ level: 'none', names: [] }) };
  const quota = { requestSpotVcpuIncrease: jest.fn().mockResolvedValue({ status: 'submitted', requestId: 'q1' }) };
  const entitlement = { reserveServerSlot: jest.fn(), finishServerAdmission: jest.fn() };
  // W4 OBO (optional): when a test passes `obo`, the interactive start/stop takes the delegated-per-user path.
  const obo = (over as { obo?: unknown }).obo;
  const mongoDeleteOne = jest.fn().mockResolvedValue({});
  const mongoFindOne = jest.fn().mockResolvedValue(null);
  const mongo = { registryCollection: () => ({ deleteOne: mongoDeleteOne, findOne: mongoFindOne, insertOne: jest.fn().mockResolvedValue({}) }) };
  // LIFE-1: the journaled real delete lives in BoxOperationsService (its own specs); here it is a recording fake that
  // runs the registry-held work inline, so these tests pin what deleteVm does BEFORE handing over.
  const boxOps = {
    findOpenForBox: jest.fn().mockResolvedValue(null),
    resume: jest.fn().mockResolvedValue({ id: 'op_resumed', state: 'completed' }),
    withDelete: jest.fn(async (_boxId: string, work: () => Promise<unknown>) => work()),
    acceptAndRun: jest.fn().mockResolvedValue({ id: 'op_1', state: 'completed' }),
  };
  // ownership operations (design §13): the REAL phase runner over an in-memory registry document
  const registry = opsFakeRepo((over as { doc?: Record<string, unknown> | null }).doc ?? null);
  const admissions = { prepare: jest.fn().mockResolvedValue('root'), admitOrReuse: jest.fn(), finishResource: jest.fn(), discovered: jest.fn() };
  const ops = new OwnershipOperationsService(registry.repo as never, {} as never, admissions as never, audit as never, disk as never);
  const svc = new MtVmOpsService(
    vmsRepo as never, accounts as never, creds as never, disk as never, compute as never, network as never, audit as never, throttle, seams,
    locks as never, quota as never, entitlement as never, mongo as never, boxOps as never, obo as never,
    undefined, undefined, ((over as { vmsService?: unknown }).vmsService ?? defaultVmsServiceStub()) as never, // placement, keptDisks, vmsService (schedule-tz rule)
    ops, undefined, undefined, over.boxAddress as never, // boxTemplates, attempts, the wake-address port (UI-F-012)
  );
  return { svc, registry, ops, admissions, vms: vmsRepo, accounts, creds, disk, compute, network, audit, throttle, locks, quota, entitlement, obo, mongoDeleteOne, mongoFindOne, boxOps };
}

/**
 * The box actions that create or permanently enlarge a billed resource need the owner's money switch (LIFE-1 Part G,
 * BOX-GATE-02). The rest of this file exercises those actions themselves, so the switch is ON by default here and OFF
 * only inside the gate's own describe. Restored after, so no other suite inherits it.
 */
const PREV_SPEND = process.env.ALLOW_LIVE_VM_CREATE;
beforeAll(() => { process.env.ALLOW_LIVE_VM_CREATE = 'true'; });
afterAll(() => { if (PREV_SPEND === undefined) delete process.env.ALLOW_LIVE_VM_CREATE; else process.env.ALLOW_LIVE_VM_CREATE = PREV_SPEND; });

describe('MtVmOpsService — the money switch gates every spend-raising box action (LIFE-1 Part G)', () => {
  beforeEach(() => { delete process.env.ALLOW_LIVE_VM_CREATE; });
  afterEach(() => { process.env.ALLOW_LIVE_VM_CREATE = 'true'; });
  const armSnap = { id: '/subscriptions/sub/resourceGroups/spot-rg/providers/Microsoft.Compute/snapshots/snap-1', name: 'snap-1' };
  const cases: Array<[string, (m: ReturnType<typeof make>) => Promise<unknown>, (m: ReturnType<typeof make>) => jest.Mock]> = [
    ['add a data disk', (m) => m.svc.attachDisk(ctx, 'v1', 32, 'Premium_LRS'), (m) => m.disk.attachDisk],
    ['grow a disk', (m) => m.svc.growDisk(ctx, 'v1', DISK.id, 128), (m) => m.disk.growDisk],
    ['take a snapshot', (m) => m.svc.createSnapshot(ctx, 'v1', 'os'), (m) => m.disk.createSnapshot],
    ['restore a snapshot', (m) => { m.disk.listSnapshots.mockResolvedValue([armSnap]); return m.svc.restoreSnapshot(ctx, 'v1', armSnap.id); }, (m) => m.disk.restoreSnapshot],
    ['resize the box', (m) => m.svc.resize(ctx, 'v1', 'Standard_F16s_v2'), (m) => m.compute.resize],
    ['add a public IP', (m) => m.svc.attachPublicIp(ctx, 'v1'), (m) => m.network.attachPublicIp],
    ['provision Bastion', (m) => m.svc.provisionBastion(ctx, 'v1'), (m) => m.network.provisionBastionHost],
  ];
  it.each(cases)('%s → 409 naming the switch, no Azure write, while the switch is off', async (_name, run, sdk) => {
    const m = make({ networkRefs: { nicRg: 'spot-rg', nicName: 'box-nic', vnetId: '/subscriptions/sub/resourceGroups/spot-rg/providers/Microsoft.Network/virtualNetworks/v', vnetOrgNonce: NONCE } });
    const err = await run(m).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect((err as Error).message).toMatch(/ALLOW_LIVE_VM_CREATE/);
    expect(sdk(m)).not.toHaveBeenCalled();
  });
  it('starting a box and setting its max price are deliberately not gated (they run an existing box)', async () => {
    const m = make();
    await expect(m.svc.setMaxPrice(ctx, 'v1', 0.5)).resolves.not.toThrow();
  });
});

describe('MtVmOpsService — org-scoped rich VM ops (Wave 3 port)', () => {
  it('listDisks resolves the org VM + its account creds, then delegates to the Azure service', async () => {
    const { svc, vms, accounts, creds, disk } = make();
    const out = await svc.listDisks(ctx, 'v1');
    expect(vms.get).toHaveBeenCalledWith(ctx, 'v1'); // scoped to the caller's org collection
    expect(accounts.get).toHaveBeenCalledWith(ctx, 'a1'); // the VM's owning account, in the same org
    expect(creds.toAccountRef).toHaveBeenCalled();
    // the delete's own proof: this org's nonce and the account's scope (no scopeRg → the box's resource group)
    expect(disk.listDisks).toHaveBeenCalledWith(ACCOUNT_REF, 'spot-rg', 'box', { orgNonce: NONCE, scope: { subscriptionId: SUB, rg: 'spot-rg' } });
    expect(out).toEqual([DISK]);
  });

  it('a VM not in the caller org → 404 (cross-org id is simply absent), no Azure call', async () => {
    const { svc, disk } = make({ vm: null });
    await expect(svc.listDisks(ctx, 'v-other')).rejects.toBeInstanceOf(NotFoundException);
    expect(disk.listDisks).not.toHaveBeenCalled();
  });

  it('a VM whose account vanished → 404, no Azure call', async () => {
    const { svc, disk } = make({ account: null });
    await expect(svc.createSnapshot(ctx, 'v1', 'os', 'snap-1')).rejects.toBeInstanceOf(NotFoundException);
    expect(disk.createSnapshot).not.toHaveBeenCalled();
  });

  it('createSnapshot generates a SERVER-SIDE, VM-namespaced name (never the raw client label) + appends the sanitized label', async () => {
    const { svc, disk } = make();
    await svc.createSnapshot(ctx, 'v1', 'os', 'nightly');
    // name is box-os-nightly-<unique> — VM+source prefixed so it cannot collide with another VM's snapshot;
    // the org nonce is stamped (last arg) so the snapshot is isolated to this org in a shared subscription
    expect(disk.createSnapshot).toHaveBeenCalledWith(ACCOUNT_REF, 'spot-rg', 'box', 'os', expect.stringMatching(/^box-os-nightly-[0-9a-z]+$/), NONCE);
  });

  it('createSnapshot keeps the unique suffix INTACT even for a max-length (64-char) VM name (codex: no truncation collision)', async () => {
    const longName = 'b'.repeat(64);
    // the mirror's azureId always ENCODES the real VM name, so the seam locator's parsed name agrees with vm.name
    // (the Step-3 rewire parses {rg,name} from azureId — a fixture where they disagree is unrealistic, not a regression).
    const longAzureId = `/subscriptions/${SUB}/resourceGroups/spot-rg/providers/Microsoft.Compute/virtualMachines/${longName}`;
    const { svc, disk } = make({ vm: { ...VM, name: longName, azureId: longAzureId }, liveAzureId: longAzureId });
    await svc.createSnapshot(ctx, 'v1', 'data');
    const generated = disk.createSnapshot.mock.calls[0][4] as string;
    expect(generated.length).toBeLessThanOrEqual(80); // Azure resource-name limit
    expect(generated).toMatch(/-data-[0-9a-z]{8,}$/); // the full unique tail survived (prefix was truncated, not the suffix)
  });

  it('createSnapshot refuses when the generated name already exists in this VM\'s snapshot set (no upsert clobber)', async () => {
    const { svc, disk } = make();
    // the name has a random component, so stub the generator and have the listing already hold that exact name
    jest.spyOn(svc as unknown as { uniqueResourceName: () => string }, 'uniqueResourceName').mockReturnValue('box-os-collide');
    disk.listSnapshots.mockResolvedValue([{ id: 's', name: 'box-os-collide' }]);
    await expect(svc.createSnapshot(ctx, 'v1', 'os')).rejects.toBeInstanceOf(BadRequestException);
    expect(disk.createSnapshot).not.toHaveBeenCalled();
  });

  it('restoreSnapshot restores a MANAGED snapshot to a SERVER-SIDE-named NEW disk, returns the new disk id', async () => {
    const { svc, disk } = make();
    expect(await svc.restoreSnapshot(ctx, 'v1', SNAP.id)).toBe('/sub/x/disks/new');
    // the membership gate lists snapshots ORG-SCOPED (nonce passed) so a foreign snapshot can never be a member
    expect(disk.listSnapshots).toHaveBeenCalledWith(ACCOUNT_REF, 'spot-rg', 'box', NONCE);
    // destination disk name is generated server-side (box-restore-<unique>), never a client-chosen same-RG name
    expect(disk.restoreSnapshot).toHaveBeenCalledWith(ACCOUNT_REF, 'spot-rg', 'eastus', SNAP.id, expect.stringMatching(/^box-restore-[0-9a-z]+$/), NONCE);
  });

  it('listSnapshots delegates org-scoped (passes the spotOrg nonce so cross-org snapshots are filtered out)', async () => {
    const { svc, disk } = make();
    await svc.listSnapshots(ctx, 'v1');
    expect(disk.listSnapshots).toHaveBeenCalledWith(ACCOUNT_REF, 'spot-rg', 'box', NONCE);
  });

  it('refuses to restore/delete a snapshot that is NOT this VM\'s (codex isolation gate), no Azure call', async () => {
    const { svc, disk } = make();
    await expect(svc.restoreSnapshot(ctx, 'v1', '/sub/OTHER/snapshots/evil')).rejects.toBeInstanceOf(NotFoundException);
    expect(disk.restoreSnapshot).not.toHaveBeenCalled();
    await expect(svc.deleteSnapshot(ctx, 'v1', '/sub/OTHER/snapshots/evil')).rejects.toBeInstanceOf(NotFoundException);
    expect(disk.deleteSnapshot).not.toHaveBeenCalled();
  });

  it('a provenance refusal from Azure (snapshot not created by the app) reaches the caller as 409 with its reason, not a 500', async () => {
    const { svc, disk } = make();
    const armSnap = { id: '/subscriptions/sub/resourceGroups/spot-rg/providers/Microsoft.Compute/snapshots/snap-1', name: 'snap-1' };
    disk.listSnapshots.mockResolvedValue([armSnap]);
    disk.deleteSnapshot.mockRejectedValueOnce(new SafeAzureError('snapshot "snap-1" not created by the app — it was left in place; delete it in Azure if you want it gone'));
    const err = await svc.deleteSnapshot(ctx, 'v1', armSnap.id).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect((err as ConflictException).message).toMatch(/not created by the app/);
    expect((err as ConflictException).getResponse()).toMatchObject({ code: 'azure-refused' }); // same envelope as the filter
    expect(disk.deleteSnapshot).toHaveBeenCalledWith(ACCOUNT_REF, 'spot-rg', 'snap-1', NONCE); // the org nonce travels with it
  });

  it('a MUTATION whose LIVE azureId differs from the mirrored record (name reuse / stale row) is refused, no Azure mutation', async () => {
    const { svc, disk } = make({ liveAzureId: '/sub/x/vm-DIFFERENT' });
    await expect(svc.createSnapshot(ctx, 'v1', 'os')).rejects.toBeInstanceOf(NotFoundException);
    expect(disk.createSnapshot).not.toHaveBeenCalled();
  });

  it('a MUTATION on a VM whose LIVE spotOrg tag is another org is refused (fresh re-gate), no Azure mutation', async () => {
    const { svc, disk } = make({ managedTags: { managedBy: 'spot-gatekeeper', spotOrg: 'n' + 'b'.repeat(24) } }); // other org
    await expect(svc.createSnapshot(ctx, 'v1', 'os', 'x')).rejects.toBeInstanceOf(NotFoundException);
    expect(disk.createSnapshot).not.toHaveBeenCalled();
  });

  it('growDisk grows a MEMBER disk by its trusted id, operating via the trusted rg/name (never the client name)', async () => {
    const { svc, disk } = make();
    await svc.growDisk(ctx, 'v1', DISK.id, 128);
    // trusted name from listDisks + RG parsed from the trusted id — not any client-supplied disk name
    expect(disk.growDisk).toHaveBeenCalledWith(ACCOUNT_REF, 'spot-rg', 'osdisk', 128);
  });

  it('growDisk refuses a disk that is NOT this VM\'s (codex membership gate), no Azure mutation', async () => {
    const { svc, disk } = make();
    await expect(svc.growDisk(ctx, 'v1', '/sub/OTHER/disks/evil', 128)).rejects.toBeInstanceOf(NotFoundException);
    expect(disk.growDisk).not.toHaveBeenCalled();
  });

  it('growDisk refuses a shrink (disks only expand), no Azure mutation', async () => {
    const { svc, disk } = make();
    await expect(svc.growDisk(ctx, 'v1', DISK.id, 32)).rejects.toBeInstanceOf(BadRequestException);
    expect(disk.growDisk).not.toHaveBeenCalled();
  });

  it('detachDisk refuses a disk that is NOT this VM\'s (codex membership gate), no Azure mutation', async () => {
    const { svc, disk } = make();
    await expect(svc.detachDisk(ctx, 'v1', '/sub/OTHER/disks/evil', false)).rejects.toBeInstanceOf(NotFoundException);
    expect(disk.detachDisk).not.toHaveBeenCalled();
  });

  it('detachDisk detaches a MEMBER disk via the resolved account + vm rg/name', async () => {
    const { svc, disk } = make();
    await svc.detachDisk(ctx, 'v1', DISK.id, true);
    // the org nonce travels with it: the disk is deleted only if the app created it (LIFE-1 Part P, BOX-PROV-01)
    expect(disk.detachDisk).toHaveBeenCalledWith(ACCOUNT_REF, 'spot-rg', 'box', DISK.id, true, NONCE);
  });

  it('compute ops (resize / maxPrice / runCommand) delegate with the resolved account', async () => {
    const { svc, compute, accounts } = make();
    await svc.resize(ctx, 'v1', 'Standard_F16s_v2');
    expect(compute.resize).toHaveBeenCalledWith(ACCOUNT_REF, 'spot-rg', 'box', 'Standard_F16s_v2');
    await svc.setMaxPrice(ctx, 'v1', -1);
    expect(compute.updateMaxPrice).toHaveBeenCalledWith(ACCOUNT_REF, 'spot-rg', 'box', -1);
    expect(await svc.runCommand(ctx, 'v1', 'echo hi')).toEqual({ output: 'ok', exitCode: 0 });
    // runtime demotion (§6): a successful run-command PROVES the write grant → provenAt['run-command'] stamped
    expect(accounts.stampCapability).toHaveBeenCalledWith(ctx, 'a1', 'provenAt', 'run-command', expect.any(Date), expect.objectContaining({ scope: VM.azureId, actions: ['Microsoft.Compute/virtualMachines/runCommand/action'] }));
  });

  it('CAPABILITY §6: run-command DISABLED by admin → 403 capability-disabled, NO Azure exec (§5.5)', async () => {
    const { svc, compute } = make({ account: { ...ACCT, capabilityIntent: { 'run-command': false } } });
    await expect(svc.runCommand(ctx, 'v1', 'echo hi')).rejects.toThrow(/capability-disabled/);
    expect(compute.runCommand).not.toHaveBeenCalled(); // gated BEFORE the guest exec — no side effect
  });

  /**
   * `RUNCOMMAND=HAYIR` (owner, 2026-09-10). The express route asks Azure for a role that cannot run code inside a
   * machine, so this refusal must exist in the product — otherwise the customer's only signal is an Azure
   * authorization error naming an action nobody told them about.
   */
  describe('an EXPRESS-connected subscription cannot run commands inside a machine', () => {
    it('refuses with its OWN reason, and never reaches Azure (§5.5)', async () => {
      const { svc, compute } = make({ account: { ...ACCT, connectRoute: 'express' } });
      const err = await svc.runCommand(ctx, 'v1', 'echo hi').catch((e) => e);
      expect(err).toBeInstanceOf(ForbiddenException);
      // Not the admin-disabled message: an operator reading "an org-admin disabled this" would go looking for a
      // switch that does not exist, which is the confusion this gate was added to remove.
      expect((err as Error).message).toMatch(/capability-unavailable/);
      expect((err as Error).message).not.toMatch(/org-admin/);
      expect(compute.runCommand).not.toHaveBeenCalled();
    });

    it('does NOT refuse an ordinary account — the gate keys on the route, not on everyone', async () => {
      // Without this the previous test would pass just as well if run-command were broken for every account.
      const { svc, compute } = make();
      await expect(svc.runCommand(ctx, 'v1', 'echo hi')).resolves.toEqual({ output: 'ok', exitCode: 0 });
      expect(compute.runCommand).toHaveBeenCalled();
    });

    it('leaves every OTHER operation on that account working', async () => {
      // The express role does grant power control and resize. Refusing those too would turn one missing permission
      // into a broken account.
      const { svc, compute } = make({ account: { ...ACCT, connectRoute: 'express' } });
      await svc.resize(ctx, 'v1', 'Standard_F16s_v2');
      expect(compute.resize).toHaveBeenCalled();
    });
  });

  /**
   * GRANT-1 AC3 (2026-10-08): the listing policy is threaded from the STORED account record at the one place this service
   * builds a credential-bearing ref (`credRef`) — express AND a bound resource group. A subscription-scoped express
   * account and an RG-bound NON-express account get the identical ref they always got (review R8-1).
   */
  describe('GRANT-1 listing policy threading (AC3)', () => {
    const BOUND_POLICY = { kind: 'resource-group', resourceGroup: 'spot-rg' };

    it('an express account bound to a resource group → snapshot and Bastion listings receive the policy', async () => {
      const { svc, disk, network } = make({ account: { ...ACCT, connectRoute: 'express', scopeRg: 'spot-rg' } });
      await svc.listSnapshots(ctx, 'v1');
      expect(disk.listSnapshots).toHaveBeenCalledWith({ ...ACCOUNT_REF, listingPolicy: BOUND_POLICY }, 'spot-rg', 'box', NONCE);
      await svc.getNetwork(ctx, 'v1');
      expect(network.bastionHostsForVnet).toHaveBeenCalledWith({ ...ACCOUNT_REF, listingPolicy: BOUND_POLICY }, '/sub/x/vnet-1');
    });

    it.each([
      ['a subscription-scoped express account (scopeRg null)', { connectRoute: 'express', scopeRg: null }],
      ['an RG-bound NON-express account', { scopeRg: 'spot-rg' }],
    ])('REGRESSION: %s → the unchanged ref, no policy', async (_name, extra) => {
      const { svc, disk } = make({ account: { ...ACCT, ...extra } });
      await svc.listSnapshots(ctx, 'v1');
      expect(disk.listSnapshots.mock.calls[0][0]).toBe(ACCOUNT_REF); // the very object the factory returned
    });

    const armVnet = (rg: string) => `/subscriptions/${SUB}/resourceGroups/${rg}/providers/Microsoft.Network/virtualNetworks/vnet-1`;
    const refsWith = (vnetId: string) => ({ nicRg: 'spot-rg', nicName: 'nic-1', ipConfigName: 'ipc', vnetId, vnetOrgNonce: NONCE });

    it('Bastion creation with the box\'s VNet OUTSIDE the bound group → 403 with its reason, before any discovery or write', async () => {
      const { svc, network } = make({ account: { ...ACCT, connectRoute: 'express', scopeRg: 'spot-rg' }, networkRefs: refsWith(armVnet('hub-rg')) });
      const err = await svc.provisionBastion(ctx, 'v1').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ForbiddenException);
      expect((err as Error).message).toMatch(/^outside-connection-scope: /);
      expect((err as Error).message).toContain('"spot-rg"'); // names the account's OWN bound group…
      expect((err as Error).message).not.toContain('hub-rg'); // …never the other group
      expect(network.bastionHostsForVnet).not.toHaveBeenCalled();
      expect(network.provisionBastionHost).not.toHaveBeenCalled();
    });

    it('Bastion creation with the VNet INSIDE the bound group proceeds (money switch on in this file)', async () => {
      const { svc, network } = make({ account: { ...ACCT, connectRoute: 'express', scopeRg: 'spot-rg' }, networkRefs: refsWith(armVnet('SPOT-RG')) });
      await svc.provisionBastion(ctx, 'v1');
      expect(network.provisionBastionHost).toHaveBeenCalled();
    });

    it('REGRESSION: an RG-bound NON-express account is not refused for a VNet elsewhere (its own grant decides)', async () => {
      const { svc, network } = make({ account: { ...ACCT, scopeRg: 'spot-rg' }, networkRefs: refsWith(armVnet('hub-rg')) });
      await svc.provisionBastion(ctx, 'v1');
      expect(network.provisionBastionHost).toHaveBeenCalled();
    });

    it('the service-level copy of the refusal (OutOfGrantScopeError) also maps to the same 403 prefix', async () => {
      const { svc, network } = make({ account: { ...ACCT, connectRoute: 'express', scopeRg: 'spot-rg' }, networkRefs: refsWith(armVnet('spot-rg')) });
      network.provisionBastionHost.mockRejectedValueOnce(new OutOfGrantScopeError(armVnet('hub-rg'), { subscriptionId: SUB, resourceGroup: 'spot-rg' }));
      const err = await svc.provisionBastion(ctx, 'v1').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ForbiddenException);
      expect((err as Error).message).toMatch(/^outside-connection-scope: /);
      expect((err as Error).message).not.toContain('hub-rg');
    });
  });

  it('run-command is RATE-LIMITED per (org,user) — over the cap → 429, with ZERO Azure side effect (§5.2/§5.6)', async () => {
    process.env.RUN_CMD_MAX_PER_WINDOW = '2';
    const { svc, compute } = make(); // reads the env at construction
    await svc.runCommand(ctx, 'v1', 'echo 1');
    await svc.runCommand(ctx, 'v1', 'echo 2');
    compute.runCommand.mockClear();
    const err = await svc.runCommand(ctx, 'v1', 'echo 3').catch((e) => e);
    expect(err).toBeInstanceOf(HttpException);
    expect((err as HttpException).getStatus()).toBe(429);
    expect(compute.runCommand).not.toHaveBeenCalled(); // rejected BEFORE resolve/audit/Azure — no side effect
    delete process.env.RUN_CMD_MAX_PER_WINDOW;
  });

  it('rejects a SECOND concurrent run-command on the SAME VM → 409, no double Azure call (per-VM mutex)', async () => {
    const { svc, compute } = make();
    let resolveFirst!: (v: { output: string; exitCode: number | null }) => void;
    compute.runCommand.mockReturnValueOnce(new Promise((res) => { resolveFirst = res; })); // first call HANGS (in-flight)
    const first = svc.runCommand(ctx, 'v1', 'sleep 100'); // acquires the per-VM lock synchronously (before the first await)
    await new Promise((r) => setImmediate(r)); // let the first call progress through resolveLive+audit to the hanging Azure call
    expect(compute.runCommand).toHaveBeenCalledTimes(1); // first is now in-flight, holding the per-VM lock
    await expect(svc.runCommand(ctx, 'v1', 'echo while-busy')).rejects.toBeInstanceOf(ConflictException);
    expect(compute.runCommand).toHaveBeenCalledTimes(1); // the concurrent 2nd never reached Azure
    resolveFirst({ output: 'done', exitCode: 0 });
    await expect(first).resolves.toEqual({ output: 'done', exitCode: 0 });
    await svc.runCommand(ctx, 'v1', 'echo after'); // lock released on finish → a fresh command is allowed
    expect(compute.runCommand).toHaveBeenCalledTimes(2);
  });

  it('a concurrent 409 STILL consumes the per-user budget — a busy VM cannot be 409-spammed past the cap (codex)', async () => {
    process.env.RUN_CMD_MAX_PER_WINDOW = '2';
    const { svc, compute } = make();
    let resolveFirst!: (v: { output: string; exitCode: number | null }) => void;
    compute.runCommand.mockReturnValueOnce(new Promise((res) => { resolveFirst = res; }));
    const first = svc.runCommand(ctx, 'v1', 'sleep'); // budget→1, acquires the lock, hangs
    await new Promise((r) => setImmediate(r));
    await expect(svc.runCommand(ctx, 'v1', 'spam')).rejects.toBeInstanceOf(ConflictException); // 409, but budget→2
    // budget is now exhausted → the NEXT attempt (even on a FREE vm) is 429 (rate), proving the 409 consumed budget
    const err = await svc.runCommand(ctx, 'v2', 'other').catch((e) => e);
    expect(err).toBeInstanceOf(HttpException);
    expect((err as HttpException).getStatus()).toBe(429);
    resolveFirst({ output: 'x', exitCode: 0 });
    await first;
    delete process.env.RUN_CMD_MAX_PER_WINDOW;
  });

  it('setMaxPrice accepts a FRACTIONAL $/hr cap (the @IsInt bug blocked $0.50)', async () => {
    const { svc, compute } = make();
    await svc.setMaxPrice(ctx, 'v1', 0.5);
    expect(compute.updateMaxPrice).toHaveBeenCalledWith(ACCOUNT_REF, 'spot-rg', 'box', 0.5);
  });

  it('setMaxPrice REJECTS a 0 / sub-$0.001 cap (guarantees instant eviction) — no Azure call (domain rule)', async () => {
    const { svc, compute } = make();
    await expect(svc.setMaxPrice(ctx, 'v1', 0)).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.setMaxPrice(ctx, 'v1', 0.0001)).rejects.toBeInstanceOf(BadRequestException);
    expect(compute.updateMaxPrice).not.toHaveBeenCalled();
  });

  it('refuses EVERY op when the LIVE VM is on-demand and the record says spot (drift) — no tag write, no power action', async () => {
    const { svc, compute } = make({ livePriority: 'ondemand' });
    await expect(svc.start(ctx, 'v1')).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.listDisks(ctx, 'v1')).rejects.toBeInstanceOf(NotFoundException); // even a read is refused, fail-closed
    expect(compute.casOverrideTag).not.toHaveBeenCalled();
    expect(compute.start).not.toHaveBeenCalled();
  });

  // ---- manual power / override (M6 §2.1: the override TAG write goes through the serialized casOverrideTag seam,
  // stamping a FRESH actionId + manualOverrideMeta so a stale wake-expiry CAS can never clobber a fresh manual action) ----
  it('start REFUSES (409) when the override lost to a concurrently-written fresher action — the power op never runs (codex 2026-07-23 F1)', async () => {
    const { svc, compute } = make();
    compute.casOverrideTag.mockResolvedValueOnce({ written: false });
    await expect(svc.start(ctx, 'v1')).rejects.toMatchObject({ status: 409 });
    expect(compute.start).not.toHaveBeenCalled(); // acting would fight the NEWEST intent
    expect(compute.deallocate).not.toHaveBeenCalled();
  });

  it('start writes the run override tag (sticky) via casOverrideTag with a fresh actionId+meta, starts the spot VM', async () => {
    const { svc, compute, vms, audit } = make();
    await svc.start(ctx, 'v1');
    // SEAM REWIRE (Step 3): the override-tag write + start go through PowerControlV1; the seam forwards the SECRETLESS
    // seam ref (arg 0) + the SAME ARM-parsed {rg,name} + the same patch to the unchanged compute.casOverrideTag/start.
    expect(compute.casOverrideTag).toHaveBeenCalledWith(SEAM_REF, 'spot-rg', 'box', null, expect.objectContaining({ manualOverride: 'run', manualOverrideUntil: '' }));
    const meta = JSON.parse((compute.casOverrideTag.mock.calls[0][4] as Record<string, string>).manualOverrideMeta);
    expect(meta).toMatchObject({ source: 'ui', wakeRequestId: null });
    expect(typeof meta.actionId).toBe('string'); // a FRESH actionId stamped on the manual write (§2.1 anti-clobber)
    expect(compute.mergeTags).not.toHaveBeenCalled(); // the override no longer goes through the un-stamped mergeTags
    expect(compute.start).toHaveBeenCalledWith(SEAM_REF, 'spot-rg', 'box');
    expect(compute.deallocate).not.toHaveBeenCalled(); // spot-only resume, never an on-demand fallback
    expect(vms.applyManualIntent).toHaveBeenCalledWith(ctx, 'v1', expect.objectContaining({ desiredState: 'running', powerState: 'starting', action: 'start' }));
    // the power transition is audited (it's also the cost running-hours event history)
    expect(audit.append).toHaveBeenCalledWith(ctx, expect.objectContaining({ action: 'start', vmAzureId: VM.azureId }));
  });

  it('stop writes the stop override tag, deallocates, and mirrors stopped/deallocating', async () => {
    const { svc, compute, vms } = make();
    await svc.stop(ctx, 'v1');
    // SEAM REWIRE (Step 3): stop → the seam's `stop`, which delegates to the unchanged compute.deallocate (retain-disk).
    expect(compute.casOverrideTag).toHaveBeenCalledWith(SEAM_REF, 'spot-rg', 'box', null, expect.objectContaining({ manualOverride: 'stop', manualOverrideUntil: '' }));
    expect(JSON.parse((compute.casOverrideTag.mock.calls[0][4] as Record<string, string>).manualOverrideMeta).source).toBe('ui');
    expect(compute.deallocate).toHaveBeenCalledWith(SEAM_REF, 'spot-rg', 'box');
    expect(vms.applyManualIntent).toHaveBeenCalledWith(ctx, 'v1', expect.objectContaining({ desiredState: 'stopped', powerState: 'deallocating', action: 'deallocate' }));
  });

  it('clearOverride writes override=none with NO power action (the worker reconciles to the schedule)', async () => {
    const { svc, compute, vms } = make();
    await svc.clearOverride(ctx, 'v1');
    // clearing the override clears its provenance too — manualOverrideMeta is emptied so no stale meta survives a clear.
    // SEAM REWIRE (Step 3): the clear goes through PowerControlV1.casOverrideTag with the SECRETLESS seam ref.
    expect(compute.casOverrideTag).toHaveBeenCalledWith(SEAM_REF, 'spot-rg', 'box', null, { manualOverride: 'none', manualOverrideUntil: '', manualOverrideMeta: '' });
    expect(compute.start).not.toHaveBeenCalled();
    expect(compute.deallocate).not.toHaveBeenCalled();
    expect(vms.applyManualIntent).toHaveBeenCalledWith(ctx, 'v1', expect.objectContaining({ action: undefined }));
  });

  it('a manual power op on a cross-org-tagged live VM is refused (resolveLive re-gate) — no tag write, no power action', async () => {
    const { svc, compute } = make({ managedTags: { managedBy: 'spot-gatekeeper', spotOrg: 'n' + 'e'.repeat(24) } });
    await expect(svc.start(ctx, 'v1')).rejects.toBeInstanceOf(NotFoundException);
    expect(compute.casOverrideTag).not.toHaveBeenCalled();
    expect(compute.start).not.toHaveBeenCalled();
  });

  // ---- §5.5 negative-security + IDOR-through-the-seam CHARACTERIZATION (Step-3 rewire) ----
  // The resolveLive IDOR / name-reuse guard MUST stay intact THROUGH the seam: the guard reads the LIVE box id from
  // `PowerControlV1.getManagedBox` (the adapter returns the live `vm.azureId` as `resourceId`, BLOCKER #1) and fires
  // BEFORE any power write — so a foreign / name-reused / on-demand box is refused with NO casOverrideTag/start/stop.

  it('IDOR name-reuse: a LIVE box whose own id differs from the mirror (delete+recreate at the same rg/name) is refused THROUGH the seam — no power write', async () => {
    // the seam's getManagedBox returns resourceId = the LIVE id; a DIFFERENT live id than the mirror's azureId fires the bind.
    const { svc, compute } = make({ liveAzureId: `/subscriptions/${SUB}/resourceGroups/spot-rg/providers/Microsoft.Compute/virtualMachines/box-RECREATED` });
    await expect(svc.start(ctx, 'v1')).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.stop(ctx, 'v1')).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.clearOverride(ctx, 'v1')).rejects.toBeInstanceOf(NotFoundException);
    // the guard fired through the seam's getManagedBox BEFORE any write — zero tag write, zero power action.
    expect(compute.getManagedVm).toHaveBeenCalled(); // the live re-gate read DID go through the seam → unchanged service
    expect(compute.casOverrideTag).not.toHaveBeenCalled();
    expect(compute.start).not.toHaveBeenCalled();
    expect(compute.deallocate).not.toHaveBeenCalled();
  });

  it('DRIFT: a LIVE on-demand box whose record says spot is refused for EVERY power op THROUGH the seam — no power write', async () => {
    const { svc, compute } = make({ livePriority: 'ondemand' });
    await expect(svc.start(ctx, 'v1')).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.stop(ctx, 'v1')).rejects.toBeInstanceOf(NotFoundException);
    expect(compute.casOverrideTag).not.toHaveBeenCalled();
    expect(compute.start).not.toHaveBeenCalled();
    expect(compute.deallocate).not.toHaveBeenCalled();
  });

  it('a live VM that vanished (getManagedBox → null) is refused — no power write', async () => {
    const { svc, compute } = make({ managedTags: null }); // getManagedVm → null → getManagedBox → null → not-managed
    await expect(svc.start(ctx, 'v1')).rejects.toBeInstanceOf(NotFoundException);
    expect(compute.casOverrideTag).not.toHaveBeenCalled();
    expect(compute.start).not.toHaveBeenCalled();
  });

  it('SECRETLESS power slice: a pure power op (start/stop/clearOverride) NEVER decrypts the credential (creds.toAccountRef not called)', async () => {
    // codex finding fix: the power slice mints the SECRETLESS seam ref (accountRefFromAccountDoc); the credential is
    // minted+attached INSIDE the adapter — so a pure power path must not call the decrypt seam at all (§5.3).
    const a = make();
    await a.svc.start(ctx, 'v1');
    expect(a.creds.toAccountRef).not.toHaveBeenCalled();
    const b = make();
    await b.svc.stop(ctx, 'v1');
    expect(b.creds.toAccountRef).not.toHaveBeenCalled();
    const c = make();
    await c.svc.clearOverride(ctx, 'v1');
    expect(c.creds.toAccountRef).not.toHaveBeenCalled();
  });

  it('HYBRID legs STILL decrypt the credential-bearing ref (disk/network have no seam) — but only AFTER the live re-gate', async () => {
    const { svc, creds, compute } = make();
    await svc.listDisks(ctx, 'v1'); // a HYBRID disk read
    expect(creds.toAccountRef).toHaveBeenCalledTimes(1); // the direct disk leg needs the decrypted ref
    // the decrypt happened AFTER the seam re-gate (getManagedVm) — a foreign/name-reused VM never reaches it.
    expect(compute.getManagedVm.mock.invocationCallOrder[0]).toBeLessThan(creds.toAccountRef.mock.invocationCallOrder[0]);
  });

  it('HYBRID leg on a name-reused / cross-org VM is refused BEFORE the credential is decrypted (no creds.toAccountRef, no disk read)', async () => {
    const { svc, creds, disk } = make({ liveAzureId: `/subscriptions/${SUB}/resourceGroups/spot-rg/providers/Microsoft.Compute/virtualMachines/box-RECREATED` });
    await expect(svc.listDisks(ctx, 'v1')).rejects.toBeInstanceOf(NotFoundException);
    expect(creds.toAccountRef).not.toHaveBeenCalled(); // re-gate refused BEFORE any decrypt
    expect(disk.listDisks).not.toHaveBeenCalled();
  });

  it('CHARACTERIZATION: a healthy manual run drives the live re-gate read + the override write + start ALL through the seam, in order', async () => {
    const { svc, compute } = make();
    await svc.start(ctx, 'v1');
    // the live re-gate read happened (through the seam → the same unchanged getManagedVm), THEN the override write, THEN start.
    expect(compute.getManagedVm).toHaveBeenCalledWith(SEAM_REF, 'spot-rg', 'box');
    const order = (m: jest.Mock) => m.mock.invocationCallOrder[0];
    expect(order(compute.getManagedVm)).toBeLessThan(order(compute.casOverrideTag)); // re-gate BEFORE the tag write
    expect(order(compute.casOverrideTag)).toBeLessThan(order(compute.start)); // tag write BEFORE the power action
  });

  // ---- network ----
  it('getNetwork resolves the primary NIC of the org VM and describes its posture (Bastion lookup when private)', async () => {
    const { svc, compute, network } = make();
    const out = await svc.getNetwork(ctx, 'v1');
    expect(compute.getPrimaryNicId).toHaveBeenCalledWith(ACCOUNT_REF, 'spot-rg', 'box');
    expect(network.describe).toHaveBeenCalledWith(ACCOUNT_REF, '/sub/x/nics/nic-1');
    expect(network.bastionHostsForVnet).toHaveBeenCalledWith(ACCOUNT_REF, '/sub/x/vnet-1'); // private → Bastion lookup
    expect(out.publicIp).toBeNull();
  });

  it('a VM with no NIC → 404, no network describe', async () => {
    const { svc, compute, network } = make();
    compute.getPrimaryNicId.mockResolvedValueOnce(null);
    await expect(svc.getNetwork(ctx, 'v1')).rejects.toBeInstanceOf(NotFoundException);
    expect(network.describe).not.toHaveBeenCalled();
  });

  it('restrictNsgSource refuses an invalid CIDR (400) before any NIC resolution / Azure call', async () => {
    const { svc, compute, network } = make();
    await expect(svc.restrictNsgSource(ctx, 'v1', 'ssh', 'not-a-cidr')).rejects.toBeInstanceOf(BadRequestException);
    expect(compute.getPrimaryNicId).not.toHaveBeenCalled();
    expect(network.restrictNsgRule).not.toHaveBeenCalled();
  });

  it('restrictNsgSource REFUSES a shared/subnet/unmanaged NSG (codex isolation gate), no Azure mutation', async () => {
    const { svc, network } = make({ networkRefs: { nicRg: 'spot-rg', nicName: 'nic-1', ipConfigName: 'ipc', nsgRg: 'spot-rg', nsgName: 'shared-nsg', nsgScope: 'subnet', nsgManaged: false, vnetId: '/sub/x/vnet-1' } });
    await expect(svc.restrictNsgSource(ctx, 'v1', 'ssh', '10.0.0.0/24')).rejects.toBeInstanceOf(BadRequestException);
    expect(network.restrictNsgRule).not.toHaveBeenCalled();
  });

  it('restrictNsgSource edits a NIC-scoped MANAGED NSG rule claimed by THIS org, then re-describes', async () => {
    const { svc, network } = make();
    await svc.restrictNsgSource(ctx, 'v1', 'ssh', '10.0.0.0/24');
    expect(network.restrictNsgRule).toHaveBeenCalledWith(ACCOUNT_REF, 'spot-rg', 'nsg-1', 'ssh', '10.0.0.0/24');
  });

  it('restrictNsgSource REFUSES a managed NSG claimed by ANOTHER org (codex: managedBy is not org-wide), no mutation', async () => {
    const otherNonce = 'n' + 'd'.repeat(24);
    const { svc, network } = make({ networkRefs: { nicRg: 'spot-rg', nicName: 'nic-1', ipConfigName: 'ipc', nsgRg: 'spot-rg', nsgName: 'nsg-1', nsgScope: 'nic', nsgManaged: true, nsgOrgNonce: otherNonce, vnetId: '/sub/x/vnet-1', vnetOrgNonce: NONCE } });
    await expect(svc.restrictNsgSource(ctx, 'v1', 'ssh', '10.0.0.0/24')).rejects.toBeInstanceOf(BadRequestException);
    expect(network.restrictNsgRule).not.toHaveBeenCalled();
  });

  it('attachPublicIp is idempotent when already public (no mutation)', async () => {
    const { svc, network } = make({ networkPosture: { publicIp: '1.2.3.4', nsgInbound: [] } });
    await svc.attachPublicIp(ctx, 'v1');
    expect(network.attachPublicIp).not.toHaveBeenCalled();
  });

  it('attachPublicIp adds a Standard IP named <vm>-pip when private, stamping the org nonce', async () => {
    const { svc, network } = make();
    await svc.attachPublicIp(ctx, 'v1');
    expect(network.attachPublicIp).toHaveBeenCalledWith(ACCOUNT_REF, 'spot-rg', 'nic-1', 'eastus', 'box-pip', NONCE);
  });

  it('detachPublicIp is idempotent when already private (no mutation)', async () => {
    const { svc, network } = make();
    await svc.detachPublicIp(ctx, 'v1');
    expect(network.detachPublicIp).not.toHaveBeenCalled();
  });

  it('provisionBastion refuses when a Bastion already serves the VNet (conflict), no provision', async () => {
    const { svc, network } = make();
    network.bastionHostsForVnet.mockResolvedValueOnce({ names: ['existing-bastion'], searched: { kind: 'subscription' } });
    const err = (await svc.provisionBastion(ctx, 'v1').catch((e: unknown) => e)) as {
      status: number;
      response?: unknown;
      message?: string;
    };
    expect(err).toMatchObject({ status: 409 });
    expect(network.provisionBastionHost).not.toHaveBeenCalled();
    // U3-b: the name came from a SUBSCRIPTION-WIDE listing, and AllExceptionsFilter echoes an HttpException verbatim.
    // The caller only needs to know one exists. Asserting the STATUS alone would not catch a regression that puts the
    // name back into the message (codex U3-R2-2).
    expect(JSON.stringify(err.response ?? err.message)).not.toContain('existing-bastion');
  });

  it('provisionBastion deploys <vm>-bastion on the org-claimed VNet, passing the org nonce', async () => {
    const { svc, network } = make();
    const out = await svc.provisionBastion(ctx, 'v1');
    expect(network.provisionBastionHost).toHaveBeenCalledWith(ACCOUNT_REF, expect.objectContaining({ vnetId: '/sub/x/vnet-1', bastionName: 'box-bastion', region: 'eastus' }), NONCE);
    expect(out).toEqual({ bastionId: '/sub/x/bastions/b1', name: 'box-bastion' });
  });

  it('provisionBastion REFUSES a VNet NOT claimed by this org (codex: VM ownership ≠ VNet ownership), no provision', async () => {
    const { svc, network } = make({ networkRefs: { nicRg: 'spot-rg', nicName: 'nic-1', ipConfigName: 'ipc', nsgScope: 'nic', nsgManaged: true, nsgOrgNonce: NONCE, vnetId: '/sub/x/shared-vnet', vnetOrgNonce: undefined } });
    await expect(svc.provisionBastion(ctx, 'v1')).rejects.toBeInstanceOf(BadRequestException);
    expect(network.provisionBastionHost).not.toHaveBeenCalled();
  });

  it('a network MUTATION on a cross-org-tagged live VM is refused (resolveLive re-gate), no Azure call', async () => {
    const { svc, network } = make({ managedTags: { managedBy: 'spot-gatekeeper', spotOrg: 'n' + 'c'.repeat(24) } });
    await expect(svc.attachPublicIp(ctx, 'v1')).rejects.toBeInstanceOf(NotFoundException);
    expect(network.describe).not.toHaveBeenCalled();
  });

  // ---- Wave 3: setSchedule — writes the schedule TAGS via the seam, BEHIND the resolveLive re-gate (design Decision B).
  // The schedule write is an INTENT write (the worker reads it + converges power); every §5.5 failure asserts ZERO
  // provider tag call (compute.mergeScheduleTags) fires, and the route/validation/audit still run for the testable path.
  const VALID_SCHEDULE = { enabled: true, openUk: '08:00', closeUk: '18:00', days: [1, 2, 3, 4, 5] };

  it('setSchedule (happy): validates → writes the merged schedule tags via the seam → audits → returns the scheduleView + tz', async () => {
    const { svc, compute, audit } = make();
    const out = await svc.setSchedule(ctx, 'v1', VALID_SCHEDULE);
    // the schedule write went THROUGH the seam (mergeScheduleTags) with the four schedule tag keys + the ARM-parsed {rg,name},
    // mapped exactly as the real Azure adapter does (the SECRETLESS seam ref, the credential minted inside the adapter).
    expect(compute.mergeScheduleTags).toHaveBeenCalledWith(SEAM_REF, 'spot-rg', 'box', {
      scheduleEnabled: 'true', openUk: '08:00', closeUk: '18:00', days: '1,2,3,4,5',
    });
    // it did NOT go through the override write (a schedule is a DISTINCT intent, never the override tag).
    expect(compute.casOverrideTag).not.toHaveBeenCalled();
    // the schedule change is audited into the org's own log (WHO changed WHICH VM's schedule).
    expect(audit.append).toHaveBeenCalledWith(ctx, expect.objectContaining({ action: 'schedule-change', vmAzureId: VM.azureId }));
    // the response is the Wave-2 MtVmSchedule shape (scheduleView + tz) DERIVED through the worker's parser.
    expect(out).toMatchObject({ enabled: true, openUk: '08:00', closeUk: '18:00', days: [1, 2, 3, 4, 5], tz: 'Europe/London' });
    // the write answers with the SAME preview the read gives (one builder, scheduleResponse)
    expect(out.nextTransition).toEqual({ kind: expect.stringMatching(/^(open|close)$/), atIso: expect.stringMatching(/Z$/) });
  });

  describe("setSchedule zone = the box's own schedule zone (scheduleTz tag → org default → deployment default)", () => {
    const saved = process.env.SCHEDULE_TZ;
    beforeEach(() => { process.env.SCHEDULE_TZ = 'Europe/London'; });
    afterEach(() => { if (saved === undefined) delete process.env.SCHEDULE_TZ; else process.env.SCHEDULE_TZ = saved; });

    it("setSchedule validates and reports in the box's own scheduleTz tag, not the deployment default", async () => {
      const tagsJson = { [TAG.scheduleTz]: 'Europe/Istanbul' };
      const vmsService = { scheduleTzFor: jest.fn().mockResolvedValue('Europe/Istanbul') };
      const { svc } = make({ vm: { ...VM, tagsJson }, vmsService });
      const out = await svc.setSchedule(ctx, 'v1', VALID_SCHEDULE);
      expect(vmsService.scheduleTzFor).toHaveBeenCalledWith(ctx, tagsJson);
      expect(out.tz).toBe('Europe/Istanbul'); // the old code answered the deployment default (Europe/London) here
    });

    it('setSchedule with the default stub resolves tag → deployment default', async () => {
      const withTag = make({ vm: { ...VM, tagsJson: { [TAG.scheduleTz]: 'Europe/Istanbul' } } });
      expect((await withTag.svc.setSchedule(ctx, 'v1', VALID_SCHEDULE)).tz).toBe('Europe/Istanbul');
      const noTag = make();
      expect((await noTag.svc.setSchedule(ctx, 'v1', VALID_SCHEDULE)).tz).toBe(process.env.SCHEDULE_TZ);
    });
  });

  it('setSchedule on an unknown id is 404 even with an invalid schedule (mirror read precedes validation)', async () => {
    const { svc, vms, compute } = make();
    vms.get.mockResolvedValueOnce(null);
    await expect(svc.setSchedule(ctx, 'nope', { enabled: true, openUk: '18:00', closeUk: '08:00', days: [1] }))
      .rejects.toBeInstanceOf(NotFoundException);
    expect(compute.mergeScheduleTags).not.toHaveBeenCalled();
  });

  it('setSchedule (happy, disabled): writes scheduleEnabled=false + clears the window, returns enabled:false', async () => {
    const { svc, compute } = make();
    const out = await svc.setSchedule(ctx, 'v1', { enabled: false, openUk: null, closeUk: null, days: [] });
    expect(compute.mergeScheduleTags).toHaveBeenCalledWith(SEAM_REF, 'spot-rg', 'box', {
      scheduleEnabled: 'false', openUk: '', closeUk: '', days: '',
    });
    expect(out).toMatchObject({ enabled: false });
    expect(out.nextTransition).toBeNull();
  });

  it('setSchedule REJECTS a bad schedule (open >= close) with 400 BEFORE any live work — no re-gate read, no tag write', async () => {
    const { svc, compute } = make();
    await expect(svc.setSchedule(ctx, 'v1', { enabled: true, openUk: '18:00', closeUk: '08:00', days: [1] }))
      .rejects.toBeInstanceOf(BadRequestException);
    expect(compute.getManagedVm).not.toHaveBeenCalled(); // validation fails FIRST → no live re-gate read at all
    expect(compute.mergeScheduleTags).not.toHaveBeenCalled(); // ZERO tag write
  });

  it('setSchedule REJECTS an enabled schedule with no days (400), no tag write', async () => {
    const { svc, compute } = make();
    await expect(svc.setSchedule(ctx, 'v1', { enabled: true, openUk: '08:00', closeUk: '18:00', days: [] }))
      .rejects.toBeInstanceOf(BadRequestException);
    expect(compute.mergeScheduleTags).not.toHaveBeenCalled();
  });

  it('setSchedule REJECTS a day outside ISO 1..7 (400), no tag write', async () => {
    const { svc, compute } = make();
    await expect(svc.setSchedule(ctx, 'v1', { enabled: true, openUk: '08:00', closeUk: '18:00', days: [8] }))
      .rejects.toBeInstanceOf(BadRequestException);
    expect(compute.mergeScheduleTags).not.toHaveBeenCalled();
  });

  it('setSchedule on a cross-org-tagged live VM is refused (resolveLive re-gate), no tag write', async () => {
    const { svc, compute } = make({ managedTags: { managedBy: 'spot-gatekeeper', spotOrg: 'n' + 'f'.repeat(24) } });
    await expect(svc.setSchedule(ctx, 'v1', VALID_SCHEDULE)).rejects.toBeInstanceOf(NotFoundException);
    expect(compute.mergeScheduleTags).not.toHaveBeenCalled();
  });

  it('setSchedule on a name-reused live VM (live id ≠ mirror) is refused (resolveLive bind), no tag write', async () => {
    const { svc, compute } = make({ liveAzureId: `/subscriptions/${SUB}/resourceGroups/spot-rg/providers/Microsoft.Compute/virtualMachines/box-RECREATED` });
    await expect(svc.setSchedule(ctx, 'v1', VALID_SCHEDULE)).rejects.toBeInstanceOf(NotFoundException);
    expect(compute.mergeScheduleTags).not.toHaveBeenCalled();
  });

  it('setSchedule on a LIVE on-demand VM whose record says spot is refused (drift re-gate), no tag write', async () => {
    const { svc, compute } = make({ livePriority: 'ondemand' });
    await expect(svc.setSchedule(ctx, 'v1', VALID_SCHEDULE)).rejects.toBeInstanceOf(NotFoundException);
    expect(compute.mergeScheduleTags).not.toHaveBeenCalled();
  });

  it('setSchedule on an UNMANAGED / vanished live VM (getManagedBox → null) is refused, no tag write', async () => {
    const { svc, compute } = make({ managedTags: null });
    await expect(svc.setSchedule(ctx, 'v1', VALID_SCHEDULE)).rejects.toBeInstanceOf(NotFoundException);
    expect(compute.mergeScheduleTags).not.toHaveBeenCalled();
  });

  it('setSchedule on a QUARANTINED VM is refused (400, codex MAJOR) — no provider tag call, no audit success row', async () => {
    // the mirror row is quarantined (it left the org's live managed set), even though its live tags transiently match.
    const { svc, compute, audit } = make({ vm: { ...VM, quarantinedAt: new Date('2026-06-30T00:00:00Z') } });
    await expect(svc.setSchedule(ctx, 'v1', VALID_SCHEDULE)).rejects.toBeInstanceOf(BadRequestException);
    expect(compute.mergeScheduleTags).not.toHaveBeenCalled(); // ZERO provider tag call on a quarantined VM
    // the quarantine refusal precedes the audit-attempt row → no schedule-change audit for a quarantined VM.
    expect(audit.append).not.toHaveBeenCalled();
  });

  it('setSchedule on a cross-org id (VM not in this org collection) → 404, no tag write', async () => {
    const { svc, compute } = make({ vm: null });
    await expect(svc.setSchedule(ctx, 'v-other', VALID_SCHEDULE)).rejects.toBeInstanceOf(NotFoundException);
    expect(compute.mergeScheduleTags).not.toHaveBeenCalled();
  });

  it('setSchedule re-gate fires BEFORE the tag write (the live read precedes the schedule write — no write on a refused VM)', async () => {
    const { svc, compute } = make();
    await svc.setSchedule(ctx, 'v1', VALID_SCHEDULE);
    const order = (m: jest.Mock) => m.mock.invocationCallOrder[0];
    expect(order(compute.getManagedVm)).toBeLessThan(order(compute.mergeScheduleTags)); // re-gate BEFORE the tag write
  });

  // ---- GATE-D OPERATIONALIZED at the SERVICE level (design Decision B codex MAJOR 3): with the REAL AzurePowerControl
  // + REAL AzureComputeService (mocked ARM client) behind the seam, the default-off ALLOW_LIVE_TAG_WRITES flag gates
  // the live SDK tag write — so gate-OFF throws the gated error and fires ZERO SDK tag call, while the route +
  // validation + audit STILL run (the mocked build is fully testable; the owner flips the flag for a real run). ----
  describe('GATE-D: the LIVE schedule-tag SDK write is gated by default-off ALLOW_LIVE_TAG_WRITES (real gate)', () => {
    const original = process.env.ALLOW_LIVE_TAG_WRITES;
    afterEach(() => { if (original === undefined) delete process.env.ALLOW_LIVE_TAG_WRITES; else process.env.ALLOW_LIVE_TAG_WRITES = original; });

    /** Build the service with the REAL Azure stack behind the seam's setScheduleTag, so the genuine GATE-D guard runs.
     *  getManagedBox (the live re-gate) is served by the same real AzureComputeService (mocked client) so resolveLive
     *  passes. The ARM client's `beginUpdateAndWait` is the SDK tag-write spy we assert fires ZERO times when gated. */
    function makeReal() {
      const realCompute = new AzureComputeService();
      const beginUpdateAndWait = jest.fn(async () => ({}));
      const client = {
        virtualMachines: {
          get: jest.fn().mockResolvedValue({ tags: { managedBy: 'spot-gatekeeper', spotOrg: NONCE }, azureId: VM.azureId, etag: 'e' }),
          beginUpdateAndWait,
        },
      };
      jest.spyOn(realCompute as never, 'clientFor').mockReturnValue(client as never);
      // 2026-07-23 Tags-API migration: the live tag write is a REST PATCH (Merge) — mock the token + fetch.
      jest.spyOn(realCompute, 'getManagementToken').mockResolvedValue('tok');
      const tagFetch = jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true, text: async () => '' } as never);
      // the live re-gate read returns a managed spot VM tagged for THIS org (so resolveLive passes to the gated write).
      jest.spyOn(realCompute, 'getManagedVm').mockResolvedValue({
        azureId: VM.azureId, name: 'box', resourceGroup: 'spot-rg', region: 'eastus', size: 'Standard_D2s_v5',
        priority: 'spot', powerState: 'deallocated', tags: { managedBy: 'spot-gatekeeper', spotOrg: NONCE },
      } as never);
      const realPower = new AzurePowerControl(realCompute);
      const seams: ProviderSeamFactory<OrgContext> = {
        forContext: () => ({
          power: realPower,
          cost: { managedSliceMtd: jest.fn(), accountTotalMtd: jest.fn(), accountTotalForOrgMtd: jest.fn() },
          identity: { credentialFor: jest.fn(), checkSession: jest.fn() },
          inventory: { listManagedBoxes: jest.fn() },
        }),
      };
      const vms = { get: jest.fn().mockResolvedValue(VM), applyManualIntent: jest.fn() };
      const accounts = { get: jest.fn().mockResolvedValue(ACCT), stampCapability: jest.fn().mockResolvedValue(undefined) };
      const creds = { toAccountRef: jest.fn().mockReturnValue(ACCOUNT_REF) };
      const audit = { append: jest.fn(), listByVmAzureId: jest.fn().mockResolvedValue([]), lastByActionForVm: jest.fn().mockResolvedValue(null) };
      const locks = { getEffectiveLock: jest.fn().mockResolvedValue({ level: 'none', names: [] }) };
      const quota = { requestSpotVcpuIncrease: jest.fn() };
      const entitlement = { reserveServerSlot: jest.fn(), finishServerAdmission: jest.fn() };
      const svc = new MtVmOpsService(
        vms as never, accounts as never, creds as never, {} as never, realCompute as never, {} as never, audit as never, new RunCommandThrottle(), seams,
        locks as never, quota as never, entitlement as never,
        { registryCollection: () => ({ deleteOne: jest.fn().mockResolvedValue({}) }) } as never,
        {} as never,
        undefined, undefined, undefined, // obo, placement, keptDisks
        defaultVmsServiceStub() as never,
      );
      return { svc, tagFetch, beginUpdateAndWait, audit };
    }

    it('gate OFF (default): setSchedule throws the gated error, fires ZERO SDK tag write — but validation + audit ran', async () => {
      delete process.env.ALLOW_LIVE_TAG_WRITES;
      const { svc, tagFetch, audit } = makeReal();
      const makeRealRefs = { tagFetch };
      await expect(svc.setSchedule(ctx, 'v1', VALID_SCHEDULE)).rejects.toBeInstanceOf(LiveTagWriteGatedError);
      expect(makeRealRefs.tagFetch).not.toHaveBeenCalled(); // the LIVE REST tag write NEVER fired (the mocked-build invariant)
      // the audit row IS written before the gated SDK write (the route ran end-to-end up to the live write) — so the
      // mocked build is fully testable: the only thing gated is the live ARM call.
      expect(audit.append).toHaveBeenCalledWith(ctx, expect.objectContaining({ action: 'schedule-change' }));
    });

    it('gate OFF still REJECTS a bad schedule with 400 BEFORE the gated write is even reached (validation precedes the gate)', async () => {
      delete process.env.ALLOW_LIVE_TAG_WRITES;
      const { svc, beginUpdateAndWait } = makeReal();
      await expect(svc.setSchedule(ctx, 'v1', { enabled: true, openUk: '18:00', closeUk: '08:00', days: [1] }))
        .rejects.toBeInstanceOf(BadRequestException);
      expect(beginUpdateAndWait).not.toHaveBeenCalled();
    });

    it('gate ON (owner real-run flip): the live Tags-API Merge fires once with ONLY the schedule keys (isolation tags untouchable by construction)', async () => {
      process.env.ALLOW_LIVE_TAG_WRITES = 'true';
      const { svc, tagFetch } = makeReal();
      const out = await svc.setSchedule(ctx, 'v1', VALID_SCHEDULE);
      expect(tagFetch).toHaveBeenCalledTimes(1); // the gate is open → the live REST tag write fires
      const [url, init] = tagFetch.mock.calls[0] as [string, { method: string; body: string }];
      expect(url).toContain('/providers/Microsoft.Resources/tags/default'); // the TAGS API, not a VM update
      expect(init.method).toBe('PATCH');
      const body = JSON.parse(init.body) as { operation: string; properties: { tags: Record<string, string> } };
      expect(body.operation).toBe('Merge');
      expect(body.properties.tags).toEqual({ scheduleEnabled: 'true', openUk: '08:00', closeUk: '18:00', days: '1,2,3,4,5' });
      // the isolation tags are NOT in the patch at all — Merge cannot drop what it does not name (by construction).
      expect(body.properties.tags.managedBy).toBeUndefined();
      expect(out).toMatchObject({ enabled: true, tz: 'Europe/London' });
    });
  });
});

/**
 * Cut-over Phase A twins on MtVmOpsService: locks (read) + clone/release/project/delete/quota-increase (mutations).
 * Every mutation runs BEHIND `resolveLive` (org-collection scope + live spotOrg re-gate + live-id bind + spot-only),
 * so a cross-org / foreign / on-demand VM is refused BEFORE any side effect. The live cloud writes are GATE-D
 * (tag writes via ALLOW_LIVE_TAG_WRITES; clone/delete via the MOCKED provision/delete seams).
 */
describe('MtVmOpsService — cut-over Phase A twins (/vms → mt/vms)', () => {
  it('getLocks live-re-gates, then delegates to AzureLockService with the VM azureId', async () => {
    const { svc, locks } = make();
    locks.getEffectiveLock.mockResolvedValue({ level: 'read-only', names: ['no-touch'] });
    const out = await svc.getLocks(ctx, 'v1');
    expect(locks.getEffectiveLock).toHaveBeenCalledWith(ACCOUNT_REF, AZ_ID);
    expect(out).toEqual({ level: 'read-only', names: ['no-touch'] });
  });
  it('getLocks on a cross-org id → 404, no lock read', async () => {
    const { svc, locks } = make({ vm: null });
    await expect(svc.getLocks(ctx, 'v-other')).rejects.toBeInstanceOf(NotFoundException);
    expect(locks.getEffectiveLock).not.toHaveBeenCalled();
  });

  // ---- clone: reserve → provision → confirm saga (a clone is a NEW server) ----
  it('cloneVm reserves a cap slot FIRST, provisions (mocked), confirms + audits (the createServer saga)', async () => {
    const { svc, entitlement, vms, audit } = make();
    const out = await svc.cloneVm(ctx, 'v1', 'box-clone');
    expect(entitlement.reserveServerSlot).toHaveBeenCalledTimes(1); // cap reserved BEFORE provisioning
    expect(vms.markProvisioned).toHaveBeenCalledTimes(1); // confirmed after the (mocked) provision
    expect(audit.append).toHaveBeenCalledWith(ctx, expect.objectContaining({ action: 'clone' }));
    expect(out).toBeDefined();
  });
  it('cloneVm rejects a bad name BEFORE any reserve/provision (400, no side effect)', async () => {
    const { svc, entitlement } = make();
    await expect(svc.cloneVm(ctx, 'v1', 'Bad Name!')).rejects.toBeInstanceOf(BadRequestException);
    expect(entitlement.reserveServerSlot).not.toHaveBeenCalled();
  });
  it('cloneVm over the plan cap (reserveServerSlot throws 402) does NOT provision or confirm', async () => {
    const { svc, entitlement, vms } = make();
    entitlement.reserveServerSlot.mockRejectedValue(new Error('PLAN_LIMIT'));
    await expect(svc.cloneVm(ctx, 'v1', 'box-clone')).rejects.toThrow('PLAN_LIMIT');
    expect(vms.markProvisioned).not.toHaveBeenCalled();
  });
  it('cloneVm compensates the reservation (removes the pending row) when provisioning fails', async () => {
    const { svc, vms } = make();
    jest.spyOn(svc as unknown as { provisionClone: () => Promise<string> }, 'provisionClone').mockRejectedValue(new Error('azure down'));
    await expect(svc.cloneVm(ctx, 'v1', 'box-clone')).rejects.toThrow('azure down');
    expect(vms.remove).toHaveBeenCalledTimes(1); // the reserved pending row is removed on failure
    expect(vms.markProvisioned).not.toHaveBeenCalled();
  });
  it('cloneVm on a foreign source, or one that drifted from its record (live re-gate fails) → 404, no reserve', async () => {
    const { svc, entitlement } = make({ livePriority: 'regular' }); // live on-demand, record absent ⇒ spot: a drift
    await expect(svc.cloneVm(ctx, 'v1', 'box-clone')).rejects.toBeInstanceOf(NotFoundException);
    expect(entitlement.reserveServerSlot).not.toHaveBeenCalled();
  });

  it('cloneVm INHERITS the source kind — an on-demand source clones to on-demand, with no bid ceiling', async () => {
    // The pending row used to hard-code `priority: 'spot'`. That was unreachable while the gate refused every
    // on-demand box, and became a live defect the moment D10 = ISLET made them clonable: the clone would have
    // recorded a box that is not the box that exists, which the new consistency check then refuses forever.
    const { svc, entitlement } = make({ livePriority: 'regular', vm: { ...VM, priority: 'on-demand', maxPrice: 0.5 } });
    await svc.cloneVm(ctx, 'v1', 'box-clone');
    expect(entitlement.reserveServerSlot).toHaveBeenCalledWith(ctx.orgId, expect.objectContaining({
      priority: 'on-demand',
      maxPrice: null, // a bid ceiling is meaningless without bidding — the source's 0.5 must NOT be carried over
    }), 'clone');
  });

  it('cloneVm still clones a spot source as spot, carrying its bid ceiling', async () => {
    const { svc, entitlement } = make({ livePriority: 'spot', vm: { ...VM, priority: 'spot', maxPrice: 0.5 } });
    await svc.cloneVm(ctx, 'v1', 'box-clone');
    expect(entitlement.reserveServerSlot).toHaveBeenCalledWith(ctx.orgId, expect.objectContaining({ priority: 'spot', maxPrice: 0.5 }), 'clone');
  });

  // ---- release: the `release` OPERATION of design §13.6.3 (requested → tag → verified → mirror removed → released) ----
  const REL_KEY = AZ_ID.toLowerCase();
  const heldRelease = (over: Record<string, unknown> = {}) => ({
    _id: REL_KEY, orgId: 'oeng', accountId: 'a1', state: 'op', gen: 4, nonce: 'att-held', claimedAt: new Date(), receipts: [],
    azure: { resourceId: REL_KEY, subscriptionId: SUB, resourceGroup: 'spot-rg', name: 'box', instanceId: 'inst-1' },
    op: {
      id: 'op-rel', request: 'release', attempt: 'none', step: 2, phase: 'requested-recorded', startedAt: new Date(), renewedAt: new Date(), maxAgeAt: new Date(Date.now() + 1_800_000),
      actor: 'user:u', target: { mirrorId: 'v1' }, prior: { state: 'unclaimed', orgId: 'oeng', nonce: 'none', claimedAt: new Date() }, writes: [], ...over,
    },
  });
  const factsOf = (audit: { append: jest.Mock }, action: string) => audit.append.mock.calls.filter((c) => c[1].action === action).map((c) => c[1] as { detail: string; providerEventId?: string });
  const identity = (tags: Record<string, string>, extra: Record<string, unknown> = {}) => ({ azureId: AZ_ID, tags, instanceId: 'inst-1', ...extra });

  it('release: requests (attempt fact), removes managedBy THROUGH THE LEDGER, drops the mirror and writes the success fact in ONE step, then the document is `released` with a receipt', async () => {
    const { svc, audit, compute, vms, registry } = make();
    compute.getVmIdentityTags.mockResolvedValue(identity({ managedBy: 'spot-gatekeeper', spotOrg: NONCE }));
    const res = await svc.release(ctx, 'v1');
    expect(res).toMatchObject({ outcome: 'released', operationId: expect.any(String) });
    expect(compute.removeTags).toHaveBeenCalledWith(ACCOUNT_REF, 'spot-rg', 'box', ['managedBy'], expect.any(LedgerToken));
    // order: requested fact → tag write → mirror removal + success fact (the old code claimed "tag removed" BEFORE the write)
    const releaseFacts = factsOf(audit, 'release');
    expect(releaseFacts.map((f) => f.providerEventId)).toEqual([expect.stringMatching(/:requested$/), expect.stringMatching(/:recorded$/)]);
    expect(releaseFacts[0].detail).not.toMatch(/tag removed/);
    expect(releaseFacts[1].detail).toMatch(/managedBy tag removed and verified/);
    expect(compute.removeTags.mock.invocationCallOrder[0]).toBeGreaterThan(audit.append.mock.invocationCallOrder[0]);
    expect(vms.removeInSession).toHaveBeenCalledWith(ctx, 'v1', expect.anything());
    expect(registry.doc()).toMatchObject({ state: 'released', receipts: [expect.objectContaining({ request: 'release', mirrorId: 'v1', outcome: 'released' })] });
  });

  it('UI-F-012 happy: a released box gives up its wake address once its mirror row is gone — mapping removed, host claim free', async () => {
    // the REAL Domains service over the in-memory fakes, behind the adapter MtBoxAddressModule provides; `mirror` is the org's
    // VM mirror as the Domains service reads it, so the release's mirror removal takes the box out of it
    const mirror = [{ azureId: AZ_ID, accountId: 'a1' }];
    const store = new FakeDomainsStore();
    const hosts = new FakeHostRegistryGlobal();
    const resolver = new FakeResolver();
    const domains = new MtDomainsService(
      store as never, new FakeDomainRegistry() as never, hosts as never, resolver as never, new InProcessDomainEvents() as never,
      fakeAudit() as never, fakeAccounts({ oeng: ['a1'] }) as never, fakeVms({ oeng: mirror }) as never,
      { hmacKey: 'a-server-side-hmac-key-at-least-32-bytes-long-xx', ourCa: 'letsencrypt.org', activatorTarget: 'activator.example.net', now: () => Date.now(), newId: () => 'd' + randomBytes(12).toString('hex') },
      { getByHost: jest.fn(async () => null) } as never,
      undefined, updatedInstallationGuard(),
    );
    const d = await domains.register(ctx, { domain: 'acme.dev', accountId: 'a1' });
    const ch = await domains.issueChallenge(ctx, d.id);
    resolver.txtByName[ch.recordName] = { txt: [ch.recordValue], ok: true };
    await domains.verify(ctx, d.id, 'corr-1');
    expect(await domains.ensureBoxAddress(ctx, d.id, 'box', AZ_ID)).toEqual({ ok: true, host: 'box.acme.dev' });
    const port: BoxAddressPort = {
      ensure: (c, id, sub, boxAzureId) => domains.ensureBoxAddress(c, id, sub, boxAzureId),
      release: (c, boxAzureId) => domains.releaseBoxAddresses(c, boxAzureId),
    };
    const release = jest.spyOn(port, 'release');

    const { svc, compute, vms } = make({ boxAddress: port });
    vms.removeInSession.mockImplementation(async () => { mirror.splice(0, 1); return true; });
    compute.getVmIdentityTags.mockResolvedValue(identity({ managedBy: 'spot-gatekeeper', spotOrg: NONCE }));
    expect(await svc.release(ctx, 'v1')).toMatchObject({ outcome: 'released' });
    expect(release).toHaveBeenCalledWith(ctx, AZ_ID); // the caller's ctx, the id as the box row spells it
    expect(release.mock.invocationCallOrder[0]).toBeGreaterThan(vms.removeInSession.mock.invocationCallOrder[0]); // after the row is gone
    expect(await store.repo('oeng').boxMappings().findOne({ _id: 'box.acme.dev' })).toBeNull();
    expect(hosts.rows.has('box.acme.dev')).toBe(false);
  });

  it('release: a GATE-D tag-write throw leaves the mirror row intact, the failed edge restores the prior shape and a refusal fact is written', async () => {
    const { svc, compute, vms, audit, registry } = make();
    compute.getVmIdentityTags.mockResolvedValue(identity({ managedBy: 'spot-gatekeeper', spotOrg: NONCE }));
    compute.removeTags.mockRejectedValue(new LiveTagWriteGatedError('removeTags'));
    await expect(svc.release(ctx, 'v1')).rejects.toBeInstanceOf(LiveTagWriteGatedError);
    expect(vms.removeInSession).not.toHaveBeenCalled();
    expect(factsOf(audit, 'release-refused')).toHaveLength(1);
    expect(factsOf(audit, 'release').filter((f) => /:recorded$/.test(f.providerEventId ?? ''))).toEqual([]); // no success fact
    expect(registry.doc()).toBeNull(); // prior was "absent"
  });

  it('release: a tag removal with NO ANSWER keeps the mirror, ends the attempt, and answers 409 "not yet confirmed" with the operation id', async () => {
    const { svc, compute, vms, registry } = make();
    compute.getVmIdentityTags.mockResolvedValue(identity({ managedBy: 'spot-gatekeeper', spotOrg: NONCE }));
    compute.removeTags.mockRejectedValue(new OwnershipWriteAnswerError('no answer', { state: 'unknown', reason: 'timeout' }, 0));
    await expect(svc.release(ctx, 'v1')).rejects.toMatchObject({ status: 409, response: { code: 'ownership-write-unconfirmed', operationId: expect.any(String) } });
    expect(vms.removeInSession).not.toHaveBeenCalled();
    expect(registry.doc()).toMatchObject({ state: 'op', op: { phase: 'requested-recorded', attempt: 'none' } });
  });

  it('release RETRY after a crashed attempt (tag gone, mirror left): the already-released proof (same ARM id + instance id, no managedBy, spotOrg ours) completes the operation — no tag write', async () => {
    const { svc, compute, vms, registry, audit } = make({ doc: heldRelease() });
    compute.getVmIdentityTags.mockResolvedValue(identity({ spotOrg: NONCE })); // managedBy gone, spotOrg still ours
    const res = await svc.release(ctx, 'v1');
    expect(res.outcome).toBe('already-released');
    expect(compute.removeTags).not.toHaveBeenCalled();
    expect(vms.removeInSession).toHaveBeenCalledWith(ctx, 'v1', expect.anything());
    expect(registry.doc()).toMatchObject({ state: 'released' });
    expect(registry.doc()!.receipts[0].opId).toBe('op-rel'); // the SAME operation was finished
    expect(factsOf(audit, 'release').at(-1)!.detail).toMatch(/already removed by a prior attempt/);
  });

  it('release RETRY refuses when the live VM is NOT provably ours-released (foreign spotOrg) and no removal of ours landed — mirror kept, nothing dropped', async () => {
    const { svc, compute, vms } = make({ doc: heldRelease() });
    compute.getVmIdentityTags.mockResolvedValue(identity({ spotOrg: 'n' + 'z'.repeat(24) }));
    await expect(svc.release(ctx, 'v1')).rejects.toBeInstanceOf(NotFoundException);
    expect(vms.removeInSession).not.toHaveBeenCalled();
  });

  it('release RETRY refuses when a managedBy ALIAS is still on the VM — the release did not land, and it is not OUR canonical claim to remove (codex 2026-10-21 R4-2)', async () => {
    const { svc, compute, vms } = make({ doc: heldRelease() });
    compute.getVmIdentityTags.mockResolvedValue(identity({ ManagedBy: 'spot-gatekeeper', spotOrg: NONCE }));
    await expect(svc.release(ctx, 'v1')).rejects.toBeInstanceOf(NotFoundException);
    expect(compute.removeTags).not.toHaveBeenCalled();
    expect(vms.removeInSession).not.toHaveBeenCalled();
  });

  it('release: a landed removal of ours is VERIFIED on resume (landed → verified through the ticket) and the operation finishes as a release', async () => {
    const h = make({ doc: heldRelease({ writes: [{ seq: 0, kind: 'vm-tags-delete', resourceId: REL_KEY, intent: {}, state: 'landed', issueBy: new Date() }] }) });
    h.compute.getVmIdentityTags.mockResolvedValue(identity({ spotOrg: 'n' + 'z'.repeat(24) })); // someone else took the VM after OUR removal landed
    const fenced = h.registry.repo.fencedStep;
    h.registry.repo.fencedStep = jest.fn(async (...a: Parameters<typeof fenced>) => fenced(...a));
    const res = await h.svc.release(ctx, 'v1');
    expect(res.outcome).toBe('released');
    expect(h.compute.removeTags).not.toHaveBeenCalled();
  });

  it('release outcome VM GONE (404): released locally, nothing to untag, no tag write', async () => {
    const { svc, compute, registry, audit } = make({ doc: heldRelease() });
    compute.getVmIdentityTags.mockResolvedValue(null);
    const res = await svc.release(ctx, 'v1');
    expect(res.outcome).toBe('vm-gone');
    expect(compute.removeTags).not.toHaveBeenCalled();
    expect(registry.doc()).toMatchObject({ state: 'released', receipts: [expect.objectContaining({ outcome: 'vm-gone' })] });
    expect(factsOf(audit, 'release').at(-1)!.detail).toMatch(/no longer exists in Azure/);
  });

  it('release outcome VM REPLACED (another instance id at that address): released locally and the NEW machine is not touched', async () => {
    const { svc, compute, registry, audit } = make({ doc: heldRelease() });
    compute.getVmIdentityTags.mockResolvedValue(identity({ managedBy: 'spot-gatekeeper', spotOrg: NONCE }, { instanceId: 'inst-NEW' }));
    const res = await svc.release(ctx, 'v1');
    expect(res.outcome).toBe('vm-replaced');
    expect(compute.removeTags).not.toHaveBeenCalled();
    expect(registry.doc()).toMatchObject({ state: 'released' });
    expect(factsOf(audit, 'release').at(-1)!.detail).toMatch(/different machine/);
  });

  it('release outcome ACCOUNT REVOKED (Azure answers 403 to the read after the request was recorded): the operation stays unfinished with "account unavailable" — no mirror drop, no fact of success', async () => {
    const { svc, compute, vms, registry } = make({ doc: heldRelease() });
    compute.getVmIdentityTags.mockRejectedValue(Object.assign(new Error('AuthorizationFailed'), { statusCode: 403 }));
    await expect(svc.release(ctx, 'v1')).rejects.toMatchObject({ status: 409, response: { code: 'ownership-account-unavailable', operationId: 'op-rel' } });
    expect(vms.removeInSession).not.toHaveBeenCalled();
    expect(registry.doc()).toMatchObject({ state: 'op', op: { phase: 'requested-recorded', attempt: 'none' } });
  });

  it('release RESUMES BY MIRROR ID after the mirror row is gone (the registry indexes find the operation) and finishes it', async () => {
    const { svc, compute, vms, registry } = make({ vm: null, doc: heldRelease({ phase: 'verified', outcome: 'released' }) });
    const res = await svc.release(ctx, 'v1');
    expect(res).toMatchObject({ operationId: 'op-rel', outcome: 'released' });
    expect(compute.getVmIdentityTags).toHaveBeenCalledTimes(1); // takeover re-reads Azure; the verified tag write is not resent
    expect(compute.removeTags).not.toHaveBeenCalled();
    expect(vms.removeInSession).toHaveBeenCalledWith(ctx, 'v1', expect.anything()); // idempotent when the row is already gone
    expect(registry.doc()).toMatchObject({ state: 'released' });
  });

  it('release BY OPERATION ID: a retry naming a FINISHED operation gets its receipt and starts nothing new', async () => {
    const finished = { _id: REL_KEY, orgId: 'oeng', accountId: 'a1', state: 'released', gen: 6, nonce: 'none', claimedAt: new Date(), releasedAt: new Date(), azure: { resourceId: REL_KEY, subscriptionId: SUB, resourceGroup: 'spot-rg', name: 'box' },
      receipts: [{ opId: 'op-done', request: 'release', outcome: 'released', finishedAt: new Date(), mirrorId: 'v1' }] };
    const { svc, registry, compute } = make({ doc: finished });
    expect(await svc.release(ctx, 'v1', { operationId: 'op-done' })).toEqual({ operationId: 'op-done', outcome: 'released' });
    expect(registry.log).toEqual([]);
    expect(compute.removeTags).not.toHaveBeenCalled();
  });

  it('an absent mirror cannot turn an unknown named release into the latest successful receipt', async () => {
    const finished = { _id: REL_KEY, orgId: 'oeng', accountId: 'a1', state: 'released', gen: 6, nonce: 'none', claimedAt: new Date(), releasedAt: new Date(), azure: { resourceId: REL_KEY, subscriptionId: SUB, resourceGroup: 'spot-rg', name: 'box' },
      receipts: [{ opId: 'op-done', request: 'release', outcome: 'released', finishedAt: new Date(), mirrorId: 'v1' }] };
    const { svc, registry, compute } = make({ vm: null, doc: finished });
    await expect(svc.release(ctx, 'v1', { operationId: 'unknown-id' })).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.release(ctx, 'different-mirror', { operationId: 'op-done' })).rejects.toBeInstanceOf(NotFoundException);
    expect(registry.log).toEqual([]);
    expect(compute.getVmIdentityTags).not.toHaveBeenCalled();
    expect(compute.removeTags).not.toHaveBeenCalled();
  });

  it('release for an id that is not in THIS org\'s mirror and has no operation of this org → 404, no registry write, no Azure call (§2 core 1)', async () => {
    const { svc, registry, compute } = make({ vm: null });
    await expect(svc.release(ctx, 'v-foreign')).rejects.toBeInstanceOf(NotFoundException);
    expect(registry.log).toEqual([]);
    expect(compute.removeTags).not.toHaveBeenCalled();
    expect(compute.getVmIdentityTags).not.toHaveBeenCalled();
  });

  it('release is REFUSED on a quarantined box (as before) — the proof is part of the operation, so the failed edge restores the shape and nothing is written to Azure', async () => {
    const { svc, compute, registry, audit } = make({ vm: { ...VM, quarantinedAt: new Date(), quarantineReason: 'tag-drift' } });
    await expect(svc.release(ctx, 'v1')).rejects.toBeInstanceOf(BadRequestException);
    expect(compute.removeTags).not.toHaveBeenCalled();
    expect(registry.doc()).toBeNull();
    expect(factsOf(audit, 'release-refused')).toHaveLength(1);
  });

  it('release is refused when ANOTHER organization holds the registry document, before the VM is read', async () => {
    const other = { ...heldRelease(), orgId: 'other-org', state: 'confirmed', op: undefined } as Record<string, unknown>;
    delete other.op;
    const { svc, compute } = make({ doc: other });
    await expect(svc.release(ctx, 'v1')).rejects.toMatchObject({ status: 409 });
    expect(compute.removeTags).not.toHaveBeenCalled();
  });

  it('release during an adopt\'s unfinished operation (live lease) → 409 with the adopt\'s operation id', async () => {
    const adopt = heldRelease({ request: 'adopt', attempt: 'att-live', phase: 'children' });
    const { svc, compute } = make({ doc: adopt });
    await expect(svc.release(ctx, 'v1')).rejects.toMatchObject({ status: 409, response: { code: 'ownership-op-in-progress', operationId: 'op-rel', request: 'adopt' } });
    expect(compute.removeTags).not.toHaveBeenCalled();
  });

  // ---- project: idempotent no-op / audit → tag write → mirror sync ----
  it('setProject validates, audits, writes the project tag (GATE-D), then syncs the mirror scalar + tagsJson', async () => {
    const { svc, audit, compute, vms } = make();
    await svc.setProject(ctx, 'v1', 'team-a');
    expect(audit.append).toHaveBeenCalledWith(ctx, expect.objectContaining({ action: 'set-project' }));
    expect(compute.mergeTags).toHaveBeenCalledWith(ACCOUNT_REF, 'spot-rg', 'box', { project: 'team-a' });
    expect(vms.setProjectScalar).toHaveBeenCalledWith(ctx, 'v1', 'team-a');
  });
  it('setProject clearing (empty) uses removeTags + clears the scalar', async () => {
    const { svc, compute, vms } = make({ vm: { ...VM, project: 'team-a' } });
    await svc.setProject(ctx, 'v1', '');
    expect(compute.removeTags).toHaveBeenCalledWith(ACCOUNT_REF, 'spot-rg', 'box', ['project']);
    expect(vms.setProjectScalar).toHaveBeenCalledWith(ctx, 'v1', null);
  });
  it('setProject is an idempotent no-op when unchanged (no audit, no tag write)', async () => {
    const { svc, audit, compute } = make({ vm: { ...VM, project: 'team-a' } });
    await svc.setProject(ctx, 'v1', 'team-a');
    expect(audit.append).not.toHaveBeenCalled();
    expect(compute.mergeTags).not.toHaveBeenCalled();
  });
  it('setProject rejects a malformed value BEFORE any resolve/audit (400)', async () => {
    const { svc, audit } = make();
    await expect(svc.setProject(ctx, 'v1', 'bad value!!')).rejects.toBeInstanceOf(BadRequestException);
    expect(audit.append).not.toHaveBeenCalled();
  });

  // ---- delete (LIFE-1): registry → fresh row → live re-gate → lock → journaled operation ----
  it('deleteVm on a real box hands over to the journaled delete after every guard, and removes nothing itself', async () => {
    const { svc, boxOps, vms, locks } = make();
    await expect(svc.deleteVm(ctx, 'v1', { dataDisks: 'keep' })).resolves.toEqual({ id: 'op_1', state: 'completed' });
    expect(boxOps.withDelete).toHaveBeenCalledWith('v1', expect.any(Function));
    expect(locks.getEffectiveLock).toHaveBeenCalledWith(ACCOUNT_REF, VM.azureId);
    expect(boxOps.acceptAndRun).toHaveBeenCalledWith(ctx, expect.objectContaining({ account: ACCOUNT_REF, nonce: NONCE, dataDisks: 'keep' }));
    expect(vms.remove).not.toHaveBeenCalled(); // the row goes in the operation's own store step, after the VM is gone
  });
  it('deleteVm on a ReadOnly-locked VM → 409, no operation, no audit', async () => {
    const { svc, locks, audit, boxOps } = make();
    locks.getEffectiveLock.mockResolvedValue({ level: 'read-only', names: ['lk'] });
    await expect(svc.deleteVm(ctx, 'v1', {})).rejects.toBeInstanceOf(ConflictException);
    expect(boxOps.acceptAndRun).not.toHaveBeenCalled();
    expect(audit.append).not.toHaveBeenCalled();
  });
  it('deleteVm on a cross-org id → 404, no registry, no lock read, no operation', async () => {
    const { svc, locks, boxOps } = make({ vm: null });
    await expect(svc.deleteVm(ctx, 'v-other', {})).rejects.toBeInstanceOf(NotFoundException);
    expect(boxOps.withDelete).not.toHaveBeenCalled();
    expect(locks.getEffectiveLock).not.toHaveBeenCalled();
  });
  it('a Delete on a box with an unresolved operation resumes that operation instead of starting a second (A5)', async () => {
    const { svc, boxOps } = make();
    boxOps.findOpenForBox.mockResolvedValue({ _id: 'op_open' });
    await expect(svc.deleteVm(ctx, 'v1', { dataDisks: 'delete' })).resolves.toEqual({ id: 'op_resumed', state: 'completed' });
    expect(boxOps.resume).toHaveBeenCalledWith(ctx, 'op_open');
    expect(boxOps.withDelete).not.toHaveBeenCalled();
    expect(boxOps.acceptAndRun).not.toHaveBeenCalled();
  });
  it('the FRESH row read after registering refuses a fenced box → 409 (register before check, A2)', async () => {
    const { svc, vms, boxOps, locks } = make();
    vms.get.mockResolvedValueOnce(VM).mockResolvedValueOnce({ ...VM, deleting: 'op_other' });
    await expect(svc.deleteVm(ctx, 'v1', {})).rejects.toBeInstanceOf(ConflictException);
    expect(locks.getEffectiveLock).not.toHaveBeenCalled();
    expect(boxOps.acceptAndRun).not.toHaveBeenCalled();
  });

  // ---- quota-increase: resolve family → validate → throttle → submit ----
  it('requestQuotaIncrease resolves the spot family, audits the intent, submits, returns submitted', async () => {
    const { svc, audit, quota } = make();
    const out = await svc.requestQuotaIncrease(ctx, 'v1', 20);
    expect(audit.append).toHaveBeenCalledWith(ctx, expect.objectContaining({ action: 'quota-increase' }));
    expect(quota.requestSpotVcpuIncrease).toHaveBeenCalledWith(ACCOUNT_REF, 'eastus', 'standardSpotFamily', 20);
    expect(out).toMatchObject({ status: 'submitted', region: 'eastus', currentLimit: 10, requestedLimit: 20 });
  });
  it('requestQuotaIncrease rejects a newLimit ≤ current (invalid, no submit)', async () => {
    const { svc, quota } = make();
    const out = await svc.requestQuotaIncrease(ctx, 'v1', 10); // current limit is 10
    expect(out.status).toBe('invalid');
    expect(quota.requestSpotVcpuIncrease).not.toHaveBeenCalled();
  });
  it('requestQuotaIncrease throttles when a recent quota-increase row exists in THIS org (no submit)', async () => {
    const { svc, audit, quota } = make();
    audit.lastByActionForVm.mockResolvedValue({ _id: 'e1', action: 'quota-increase', createdAt: new Date() });
    const out = await svc.requestQuotaIncrease(ctx, 'v1', 20);
    expect(out.status).toBe('throttled');
    expect(quota.requestSpotVcpuIncrease).not.toHaveBeenCalled();
    expect(audit.lastByActionForVm).toHaveBeenCalledWith(ctx, AZ_ID, 'quota-increase', expect.any(Date));
  });
  it('requestQuotaIncrease on a cross-org id → 404, no submit', async () => {
    const { svc, quota } = make({ vm: null });
    await expect(svc.requestQuotaIncrease(ctx, 'v-other', 20)).rejects.toBeInstanceOf(NotFoundException);
    expect(quota.requestSpotVcpuIncrease).not.toHaveBeenCalled();
  });

  /**
   * GRANT-1 AC3b (2026-10-08): the express connection deliberately excludes the subscription-wide quota WRITE (its
   * subscription role stays read-only, owner decision SCOPE=RG+SUB), so the action is refused server-side — not only
   * hidden in the UI — and refused BEFORE any Azure call: no live re-gate read, no usage read, no audit row, no submit.
   */
  describe('quota-increase on an EXPRESS-connected subscription (GRANT-1 AC3b)', () => {
    it('refuses with a typed "not part of this connection" answer pointing to the Azure portal, and makes no Azure call', async () => {
      const { svc, compute, quota, audit, creds } = make({ account: { ...ACCT, connectRoute: 'express', scopeRg: 'spot-rg' } });
      const err = await svc.requestQuotaIncrease(ctx, 'v1', 20).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ForbiddenException);
      expect((err as Error).message).toMatch(/^capability-unavailable: /);
      expect((err as Error).message).toMatch(/not part of the permissions this subscription granted/);
      expect((err as Error).message).toMatch(/Azure portal/);
      expect(compute.getManagedVm).not.toHaveBeenCalled(); // the live re-gate is an Azure read — it did not run
      expect(compute.getVcpuUsage).not.toHaveBeenCalled();
      expect(creds.toAccountRef).not.toHaveBeenCalled(); // no credential was even built
      expect(audit.append).not.toHaveBeenCalled();
      expect(quota.requestSpotVcpuIncrease).not.toHaveBeenCalled();
    });

    it('a subscription-scoped express account is refused the same way (the route decides, not the scope)', async () => {
      const { svc, quota } = make({ account: { ...ACCT, connectRoute: 'express', scopeRg: null } });
      await expect(svc.requestQuotaIncrease(ctx, 'v1', 20)).rejects.toBeInstanceOf(ForbiddenException);
      expect(quota.requestSpotVcpuIncrease).not.toHaveBeenCalled();
    });

    it('REGRESSION: a non-express account (even RG-bound) still submits exactly as before', async () => {
      const { svc, quota } = make({ account: { ...ACCT, scopeRg: 'spot-rg' } });
      await expect(svc.requestQuotaIncrease(ctx, 'v1', 20)).resolves.toMatchObject({ status: 'submitted' });
      expect(quota.requestSpotVcpuIncrease).toHaveBeenCalledWith(ACCOUNT_REF, 'eastus', 'standardSpotFamily', 20);
    });
  });

  // ── W4 OBO — interactive start/stop under the USER's delegated Azure RBAC (AUTH-ARCHITECTURE §3d/§3e/§5.5) ──────
  describe('W4 OBO — interactive start/stop delegated per-user path', () => {
    const SESSION = 'sess-x';
    const delegatedCred = () => makeDelegatedUserCredential({ token: 'delegated-arm', expiresAt: Date.now() + 60_000, onBehalfOf: { userId: 'u', tid: 'tenant-a', oid: 'oid' } });

    /** An OboService whose exchange is mocked; enabled by default here (the flag is set in beforeEach). */
    function makeObo(over: { subject?: boolean; exchangeImpl?: () => Promise<{ token: string; expiresAt: number }> } = {}): OboService {
      const cache = new DelegatedTokenCache();
      if (over.subject !== false) {
        cache.putSubject(SESSION, { token: 'subject-tok', expiresAt: Date.now() + 300_000, userId: 'u', tid: 'tenant-a', oid: 'oid' });
      }
      const exchange = { exchange: jest.fn(over.exchangeImpl ?? (async () => ({ token: 'delegated-arm', expiresAt: Date.now() + 60_000 }))) };
      return new OboService(cache, exchange);
    }

    beforeEach(() => { process.env.AUTH_OBO_ENABLED = '1'; });
    afterEach(() => { delete process.env.AUTH_OBO_ENABLED; });

    it('happy: start under OBO performs the DELEGATED power op FIRST, then the DELEGATED tag write — NOT the workload path', async () => {
      const obo = makeObo();
      const { svc, compute, vms, audit } = make({ obo });
      await svc.start(ctx, 'v1', { sessionId: SESSION });
      // STEP 2 — delegated power op fired; the WORKLOAD start did NOT (the T4 boundary).
      expect(compute.startAsUser).toHaveBeenCalledTimes(1);
      expect(compute.startAsUser.mock.calls[0][0]).toEqual(SEAM_REF); // secretless ref
      expect(compute.startAsUser.mock.calls[0][3]).toMatchObject({ onBehalfOf: { userId: 'u' } }); // the delegated cred
      expect(compute.start).not.toHaveBeenCalled();
      // STEP 3 — the DELEGATED tag write fired (only after the delegated power succeeded); NOT the workload tag write.
      expect(compute.casOverrideTagAsUser).toHaveBeenCalledTimes(1);
      expect(compute.casOverrideTag).not.toHaveBeenCalled();
      // mirror + audit committed (actor=user). audit.append(ctx, {...}) — the entry is the 2nd arg.
      expect(vms.applyManualIntent).toHaveBeenCalled();
      expect(audit.append).toHaveBeenCalledWith(ctx, expect.objectContaining({ actorUserId: 'u', action: 'start' }));
    });

    it('happy: stop under OBO uses stopAsUser (delegated), not the workload deallocate', async () => {
      const obo = makeObo();
      const { svc, compute } = make({ obo });
      await svc.stop(ctx, 'v1', { sessionId: SESSION });
      expect(compute.stopAsUser).toHaveBeenCalledTimes(1);
      expect(compute.deallocate).not.toHaveBeenCalled();
      expect(compute.casOverrideTagAsUser).toHaveBeenCalledTimes(1);
    });

    it('§5.5(b): OBO on but NO subject token → typed 401 refuse, ZERO Azure call — NOT EVEN the workload re-gate READ (obtain-cred-before-resolveLive)', async () => {
      const obo = makeObo({ subject: false });
      const { svc, compute, vms, audit } = make({ obo });
      await expect(svc.start(ctx, 'v1', { sessionId: SESSION })).rejects.toMatchObject({ status: 401 });
      // ZERO Azure call of ANY kind: no delegated op, no workload power, no override tag, AND NOT even the
      // workload-authenticated resolveLive READ (`getManagedVm`) — the OBO check short-circuits BEFORE any Azure call
      // (codex §5.5(b) conformance: only a Mongo `resolve` precedes the OBO refusal).
      expect(compute.getManagedVm).not.toHaveBeenCalled();
      expect(compute.startAsUser).not.toHaveBeenCalled();
      expect(compute.start).not.toHaveBeenCalled();
      expect(compute.casOverrideTagAsUser).not.toHaveBeenCalled();
      expect(compute.casOverrideTag).not.toHaveBeenCalled();
      expect(vms.applyManualIntent).not.toHaveBeenCalled();
      expect(audit.append).not.toHaveBeenCalled();
    });

    it('§5.5(c): a Conditional-Access claims-challenge is surfaced as a 401 with the claims (not swallowed), ZERO side effect', async () => {
      const obo = makeObo({ exchangeImpl: async () => { throw new OboError('obo-claims-challenge', 'step-up', 'chal-abc'); } });
      const { svc, compute } = make({ obo });
      await expect(svc.start(ctx, 'v1', { sessionId: SESSION })).rejects.toMatchObject({
        status: 401,
        response: expect.objectContaining({ code: 'obo-claims-challenge', claimsChallenge: 'chal-abc' }),
      });
      expect(compute.startAsUser).not.toHaveBeenCalled();
    });

    it('§5.5(d): the USER lacks Azure RBAC → the delegated power op 403s (AzurePowerError forbidden) → obo-forbidden 403; NO override tag, NO workload start (residual-T4)', async () => {
      const obo = makeObo();
      const { svc, compute } = make({ obo });
      // the delegated power op is refused BY AZURE (a 403). The real adapter throws an AzurePowerError carrying
      // `category:'forbidden'` — shaped here as that structural error the service maps to a 403 obo-forbidden.
      (compute.startAsUser as jest.Mock).mockRejectedValueOnce(Object.assign(new Error('AuthorizationFailed'), { category: 'forbidden', name: 'AzurePowerError' }));
      await expect(svc.start(ctx, 'v1', { sessionId: SESSION })).rejects.toMatchObject({ status: 403, response: expect.objectContaining({ code: 'obo-forbidden' }) });
      // power-before-tag: because the delegated power op threw, NO override tag was written (delegated OR workload) —
      // so a later reconcile has NO worker-consumable intent to converge under the workload identity (T4).
      expect(compute.casOverrideTagAsUser).not.toHaveBeenCalled();
      expect(compute.casOverrideTag).not.toHaveBeenCalled();
      // and it was NOT silently retried as the workload identity.
      expect(compute.start).not.toHaveBeenCalled();
    });

    it('§5.5(d) variant: a typed OboError forbidden from the delegated op also maps to a 403, no workload retry', async () => {
      const obo = makeObo();
      const { svc, compute } = make({ obo });
      (compute.startAsUser as jest.Mock).mockRejectedValueOnce(new OboError('obo-forbidden', 'user lacks Azure RBAC'));
      await expect(svc.start(ctx, 'v1', { sessionId: SESSION })).rejects.toMatchObject({ status: 403 });
      expect(compute.casOverrideTagAsUser).not.toHaveBeenCalled();
      expect(compute.start).not.toHaveBeenCalled();
    });

    it('OBO OFF (flag unset) → the interactive start uses the CURRENT workload path unchanged (no delegated call)', async () => {
      delete process.env.AUTH_OBO_ENABLED;
      const obo = makeObo(); // wired but disabled by the flag
      const { svc, compute } = make({ obo });
      await svc.start(ctx, 'v1', { sessionId: SESSION });
      // the workload path (unchanged): casOverrideTag + start; NONE of the delegated *-AsUser methods.
      expect(compute.casOverrideTag).toHaveBeenCalledTimes(1);
      expect(compute.start).toHaveBeenCalledTimes(1);
      expect(compute.startAsUser).not.toHaveBeenCalled();
      expect(compute.casOverrideTagAsUser).not.toHaveBeenCalled();
    });

    it('clear-override is NOT OBO-gated (no power op) — it stays on the current path even with OBO on', async () => {
      const obo = makeObo();
      const { svc, compute } = make({ obo });
      await svc.clearOverride(ctx, 'v1');
      // no power op at all; the override-clear tag write is on the current (workload) path (W4b defers the rest).
      expect(compute.casOverrideTag).toHaveBeenCalledTimes(1);
      expect(compute.startAsUser).not.toHaveBeenCalled();
      expect(compute.stopAsUser).not.toHaveBeenCalled();
      expect(compute.casOverrideTagAsUser).not.toHaveBeenCalled();
    });

    it('the delegated token is cached per session — a 2nd start does not re-exchange (§4.4)', async () => {
      const cache = new DelegatedTokenCache();
      cache.putSubject(SESSION, { token: 'subject-tok', expiresAt: Date.now() + 300_000, userId: 'u', tid: 'tenant-a', oid: 'oid' });
      const exchange = { exchange: jest.fn(async () => ({ token: 'delegated-arm', expiresAt: Date.now() + 60_000 })) };
      const obo = new OboService(cache, exchange);
      const { svc } = make({ obo });
      await svc.start(ctx, 'v1', { sessionId: SESSION });
      await svc.stop(ctx, 'v1', { sessionId: SESSION });
      expect(exchange.exchange).toHaveBeenCalledTimes(1); // one exchange, reused from cache
      expect(cache.getDelegated(SESSION, 'tenant-a', ARM_DELEGATED_SCOPE)).toBeDefined();
    });

    it('OBO REQUIRED (flag on) but the service is UNWIRED (@Optional absent) → FAIL-CLOSED 403, NO workload escalation, NO side effect', async () => {
      // the flag is on but no OboService was injected (misconfiguration). Fail closed — never silently run the
      // interactive op on the workload identity (an operator who enabled OBO must get the enforced per-user behavior).
      const { svc, compute, vms, audit } = make(); // no obo
      await expect(svc.start(ctx, 'v1', { sessionId: SESSION })).rejects.toMatchObject({ status: 403 });
      // no delegated call (impossible without a service) AND no workload escalation AND no side effect.
      expect(compute.startAsUser).not.toHaveBeenCalled();
      expect(compute.start).not.toHaveBeenCalled();
      expect(compute.casOverrideTag).not.toHaveBeenCalled();
      expect(vms.applyManualIntent).not.toHaveBeenCalled();
      expect(audit.append).not.toHaveBeenCalled();
      void delegatedCred; // referenced
    });
  });
});

// ── deleteVm (LIFE-1): the guards it runs before handing a real box to the journaled delete ───────────────────────
// The operation itself (inventory, transition table, stores) is pinned in box-delete.executor.spec.ts and
// box-operations.service.spec.ts; these pin the org-scoped resolution, the live re-gate, the lock preflight and the
// mock/pending short-circuits.
describe('MtVmOpsService — deleteVm (box delete + cascade preflight)', () => {
  it('a live VM that fails the re-gate (not this org) → 404 inside the registration, no lock read, no operation', async () => {
    const { svc, boxOps, locks } = make({ managedTags: { managedBy: 'spot-gatekeeper', spotOrg: 'someone-else' } });
    await expect(svc.deleteVm(ctx, 'v1', {})).rejects.toBeInstanceOf(NotFoundException);
    expect(boxOps.withDelete).toHaveBeenCalled();
    expect(locks.getEffectiveLock).not.toHaveBeenCalled();
    expect(boxOps.acceptAndRun).not.toHaveBeenCalled();
  });

  it('a live VM whose kind differs from the record → 404, no operation (drift gate, fail-closed)', async () => {
    const { svc, boxOps } = make({ livePriority: 'regular' });
    await expect(svc.deleteVm(ctx, 'v1', {})).rejects.toBeInstanceOf(NotFoundException);
    expect(boxOps.acceptAndRun).not.toHaveBeenCalled();
  });

  it('a MOCK-provisioned box (azureId /subscriptions/mock/…) deletes WITHOUT the live Azure re-gate (bug 2026-07-25)', async () => {
    // regression: the live re-gate threw AzurePowerError (subscription 'mock' ≠ account scope) → a 500 on delete.
    const mockAzureId = '/subscriptions/mock/resourceGroups/spot-rg/providers/Microsoft.Compute/virtualMachines/box';
    const { svc, vms, compute, boxOps } = make({ vm: { ...VM, azureId: mockAzureId } });
    await expect(svc.deleteVm(ctx, 'v1', {})).resolves.toBeNull(); // null → the route answers 204, as before
    expect(compute.getManagedVm).not.toHaveBeenCalled(); // the live ownership re-gate is SKIPPED for a mock box
    expect(vms.remove).toHaveBeenCalledWith(ctx, 'v1'); // only the record goes — there is nothing in Azure
    expect(boxOps.withDelete).not.toHaveBeenCalled();
  });

  it('the mock-skip is DELETE-ONLY: a non-delete op (start) on a MOCK-azureId box STILL runs the live re-gate (codex HIGH)', async () => {
    // security: resolveLive must NOT exempt a mock box, or a mock box could name-collide with a real VM and drive a
    // live op (reimage/redeploy/…) onto it. So `start` on a mock box must still hit the getManagedBox re-gate.
    const mockAzureId = '/subscriptions/mock/resourceGroups/spot-rg/providers/Microsoft.Compute/virtualMachines/box';
    const { svc, compute } = make({ vm: { ...VM, azureId: mockAzureId }, liveAzureId: mockAzureId });
    await svc.start(ctx, 'v1').catch(() => undefined); // pass or refuse — the POINT is the re-gate ran
    expect(compute.getManagedVm).toHaveBeenCalled(); // the re-gate is NOT skipped outside deleteVm
  });

  it('deleting a box that is still provisioning (pending:) → 409, no re-gate, no remove (codex MEDIUM: never orphan a live VM)', async () => {
    const { svc, vms, compute } = make({ vm: { ...VM, azureId: 'pending:v1' } });
    await expect(svc.deleteVm(ctx, 'v1', {})).rejects.toBeInstanceOf(ConflictException);
    expect(compute.getManagedVm).not.toHaveBeenCalled(); // refused before any live read
    expect(vms.remove).not.toHaveBeenCalled(); // the mirror stays — the stale-pending reaper owns it
  });

  /**
   * OWNER DECISION D10 = `ISLET` (2026-09-09): an on-demand box the owner authorised at create time is operable.
   *
   * WHY THESE TESTS HAD TO BE WRITTEN RATHER THAN INHERITED. Every pre-existing test above sets only the LIVE
   * priority and leaves the mirror fixture's `priority` ABSENT, so after the change they all still refuse — as a
   * DRIFT, not as a spot-only rule. They stayed green through the change and therefore prove nothing about the
   * capability it delivers. Nothing would have flagged that; only writing the case does.
   */
  describe('on-demand parity (D10 = ISLET)', () => {
    it('ALLOWS every power op on an on-demand box whose record agrees — the capability the decision delivers', async () => {
      const { svc, compute } = make({ livePriority: 'regular', vm: { ...VM, priority: 'on-demand' } });
      await svc.start(ctx, 'v1');
      expect(compute.casOverrideTag).toHaveBeenCalled();
    });

    it('ALLOWS it under the WORKER\'s spelling too, which is what the row holds after the first reconcile pass', async () => {
      // mt-reconcile.service.ts:115 rewrites the row to 'ondemand' (no hyphen); the create saga wrote 'on-demand'.
      // A fix that handled only one spelling would work until the worker ran, then start refusing.
      const { svc, compute } = make({ livePriority: 'regular', vm: { ...VM, priority: 'ondemand' } });
      await svc.start(ctx, 'v1');
      expect(compute.casOverrideTag).toHaveBeenCalled();
    });

    it('REFUSES the reverse drift — record on-demand, live spot — with no power write', async () => {
      const { svc, compute } = make({ livePriority: 'spot', vm: { ...VM, priority: 'on-demand' } });
      await expect(svc.start(ctx, 'v1')).rejects.toBeInstanceOf(NotFoundException);
      expect(compute.casOverrideTag).not.toHaveBeenCalled();
      expect(compute.start).not.toHaveBeenCalled();
    });

    it('REFUSES a record whose priority is present but unreadable — fail-closed, no power write', async () => {
      const { svc, compute } = make({ livePriority: 'spot', vm: { ...VM, priority: 'lowpriority' } });
      await expect(svc.start(ctx, 'v1')).rejects.toBeInstanceOf(NotFoundException);
      expect(compute.casOverrideTag).not.toHaveBeenCalled();
    });

    it('still ALLOWS a spot box whose record predates the priority field — no regression for existing servers', async () => {
      const { svc, compute } = make({ livePriority: 'spot' }); // VM fixture carries no priority at all
      await svc.start(ctx, 'v1');
      expect(compute.casOverrideTag).toHaveBeenCalled();
    });

    it('refuses a DRIFTED box for READS as well as writes — the gate covers both, and no credential is decrypted', async () => {
      const { svc, creds } = make({ livePriority: 'regular' }); // record absent → spot; live on-demand → drift
      await expect(svc.listDisks(ctx, 'v1')).rejects.toBeInstanceOf(NotFoundException);
      expect(creds.toAccountRef).not.toHaveBeenCalled();
    });

    it('the ORG-tag defence still fires first when the priorities agree — the new check did not replace it', async () => {
      const { svc, compute } = make({ managedTags: { managedBy: 'spot-gatekeeper', spotOrg: 'someone-else' },
                                      livePriority: 'regular', vm: { ...VM, priority: 'on-demand' } });
      await expect(svc.start(ctx, 'v1')).rejects.toBeInstanceOf(NotFoundException);
      expect(compute.casOverrideTag).not.toHaveBeenCalled();
    });

    it('setMaxPrice REFUSES an on-demand box at its OWN site — a bid ceiling needs bidding', async () => {
      // Until D10 this was true only because the distant gate refused every on-demand box. The claim is in this
      // method's own docstring, so the enforcement belongs here.
      const { svc, compute } = make({ livePriority: 'regular', vm: { ...VM, priority: 'on-demand' } });
      await expect(svc.setMaxPrice(ctx, 'v1', 0.5)).rejects.toBeInstanceOf(BadRequestException);
      expect(compute.updateMaxPrice).not.toHaveBeenCalled();
    });

    it('setMaxPrice still works on a spot box', async () => {
      const { svc, compute } = make({ livePriority: 'spot', vm: { ...VM, priority: 'spot' } });
      await svc.setMaxPrice(ctx, 'v1', 0.5);
      expect(compute.updateMaxPrice).toHaveBeenCalled();
    });

    it('requestQuotaIncrease REFUSES an on-demand box — it resolves the SPOT vCPU family', async () => {
      const { svc, compute } = make({ livePriority: 'regular', vm: { ...VM, priority: 'ondemand' } });
      await expect(svc.requestQuotaIncrease(ctx, 'v1', 20)).rejects.toBeInstanceOf(BadRequestException);
      expect(compute.getVcpuUsage).not.toHaveBeenCalled();
    });
  });
});
/* ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
 * PRE-CREATE placement advice (decision D13, group C) — the ranking service existed with no HTTP route at all.
 * ───────────────────────────────────────────────────────────────────────────────────────────────────────────── */
describe('MtVmOpsService.placementAdvice — capacity, and ONLY capacity', () => {
  const ctx = { userId: 'u1', orgId: 'o1', role: 'org-admin', subtreeIds: ['o1'] } as never;
  const acct = { _id: 'a1', subscriptionId: 'sub', azureTenantId: 'ten', source: 'sp-secret', spClientId: 'c', scopeRg: null } as never;

  function make(over: { placement?: unknown; account?: unknown } = {}) {
    const accounts = { get: jest.fn().mockResolvedValue('account' in over ? over.account : acct) };
    const creds = { toAccountRef: jest.fn().mockResolvedValue({ subscriptionId: 'sub', tenantId: 'ten', source: 'sp' }) };
    const svc = new (MtVmOpsService as unknown as new (...a: unknown[]) => MtVmOpsService)(
      {} as never, accounts as never, creds as never, {} as never, {} as never, {} as never, {} as never,
      {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never /* boxOps */, undefined,
      'placement' in over ? over.placement : undefined,
    );
    return { svc, accounts, creds };
  }

  it('ranks the live scores and names the best region with capacity', async () => {
    const placement = { getSpotPlacementScores: jest.fn().mockResolvedValue({ reason: 'ok', raw: [{ region: 'eastus', level: 'low', restricted: false, quotaAvailable: true }, { region: 'westeurope', level: 'high', restricted: false, quotaAvailable: true }], answeredAt: Date.parse('2026-09-22T09:00:00Z') }) };
    const { svc } = make({ placement });
    const a = await svc.placementAdvice(ctx, 'a1', 'Standard_F8s_v2', ['eastus', 'westeurope']);
    expect(a.reason).toBe('ok');
    expect(a.best).toBe('westeurope');
    expect(a.scores.map((s) => s.region)).toEqual(['westeurope', 'eastus']); // best-first
    expect(a.asOf).toBe('2026-09-22T09:00:00.000Z'); // DA8: the time Azure answered, not the time it was read
  });

  it('DEGRADES rather than inventing a score when the preview API refuses or is missing', async () => {
    for (const reason of ['forbidden', 'unavailable'] as const) {
      const placement = { getSpotPlacementScores: jest.fn().mockResolvedValue({ reason, raw: [], answeredAt: Date.now() }) };
      const a = await make({ placement }).svc.placementAdvice(ctx, 'a1', 'Standard_F8s_v2', ['eastus']);
      expect(a.reason).toBe(reason);
      expect(a.scores).toEqual([]);
      expect(a.best).toBeNull(); // a fabricated "best" would send someone to a region on the strength of nothing
    }
  });

  it('with no placement seam wired it is unavailable — never a silent "no capacity anywhere"', async () => {
    const a = await make().svc.placementAdvice(ctx, 'a1', 'Standard_F8s_v2', ['eastus']);
    expect(a.reason).toBe('unavailable');
    expect(a.best).toBeNull();
  });

  it('refuses an account that is not in this org, and asks Azure nothing', async () => {
    const placement = { getSpotPlacementScores: jest.fn() };
    const { svc } = make({ placement, account: null });
    await expect(svc.placementAdvice(ctx, 'someone-elses', 'Standard_F8s_v2', ['eastus'])).rejects.toThrow(/no such account/i);
    expect(placement.getSpotPlacementScores).not.toHaveBeenCalled();
  });

  it('an empty region list is OK with no scores — not a claim that Azure failed', async () => {
    const placement = { getSpotPlacementScores: jest.fn() };
    const { svc } = make({ placement });
    const a = await svc.placementAdvice(ctx, 'a1', 'Standard_F8s_v2', []);
    expect(a.reason).toBe('ok');
    expect(a.scores).toEqual([]);
    expect(placement.getSpotPlacementScores).not.toHaveBeenCalled(); // nothing to ask about
  });

  it('de-duplicates the candidate regions before asking', async () => {
    const placement = { getSpotPlacementScores: jest.fn().mockResolvedValue({ reason: 'ok', raw: [], answeredAt: Date.now() }) };
    const { svc } = make({ placement });
    await svc.placementAdvice(ctx, 'a1', 'Standard_F8s_v2', ['eastus', 'eastus', 'westeurope']);
    expect(placement.getSpotPlacementScores).toHaveBeenCalledWith(expect.anything(), 'Standard_F8s_v2', ['eastus', 'westeurope']);
  });

  it('SAYS it is capacity only — the four spot block classes must not collapse into one number (DOMAIN §4)', async () => {
    const placement = { getSpotPlacementScores: jest.fn().mockResolvedValue({ reason: 'ok', raw: [{ region: 'eastus', level: 'high', restricted: false, quotaAvailable: true }], answeredAt: Date.now() }) };
    const a = await make({ placement }).svc.placementAdvice(ctx, 'a1', 'Standard_F8s_v2', ['eastus']);
    expect(a.note).toMatch(/capacity only/i);
    expect(a.note).toMatch(/quota/i);
    expect(a.note).toMatch(/max-price/i);
    expect(a.note).toMatch(/when it was asked \(the time is shown\)/i); // Azure's own caveat: a score is momentary
    expect(a.note).toMatch(/not eviction risk/i); // DA5: capacity odds are not the odds of staying up
    expect(a.note).toMatch(/at most eight regions/i); // DA5: the comparison is bounded, and says so
  });
});

describe('MtVmOpsService.attachExistingDisk (LIFE-1 Part D4)', () => {
  it('runs the live ownership re-gate, then hands the box and disk to the kept-disk service', async () => {
    const m = make();
    const keptDisks = { attachToBox: jest.fn(async () => undefined) };
    (m.svc as unknown as { keptDisks: unknown }).keptDisks = keptDisks;
    await m.svc.attachExistingDisk(ctx, 'v1', '/subscriptions/s/resourceGroups/spot-rg/providers/Microsoft.Compute/disks/kept');
    expect(m.compute.getManagedVm).toHaveBeenCalled(); // the re-gate ran
    expect(keptDisks.attachToBox).toHaveBeenCalledWith(ctx, expect.anything(), ACCOUNT_REF, expect.objectContaining({ _id: 'v1' }), '/subscriptions/s/resourceGroups/spot-rg/providers/Microsoft.Compute/disks/kept');
  });

  it('is NOT money-gated (it creates nothing): works with the switch off', async () => {
    const prev = process.env.ALLOW_LIVE_VM_CREATE;
    delete process.env.ALLOW_LIVE_VM_CREATE;
    try {
      const m = make();
      const keptDisks = { attachToBox: jest.fn(async () => undefined) };
      (m.svc as unknown as { keptDisks: unknown }).keptDisks = keptDisks;
      await expect(m.svc.attachExistingDisk(ctx, 'v1', '/x/disks/kept')).resolves.toBeUndefined();
    } finally {
      if (prev !== undefined) process.env.ALLOW_LIVE_VM_CREATE = prev;
    }
  });

  it('a foreign box (cross-org id) → 404 before anything; without the service wired → 503', async () => {
    const m = make({ vm: null });
    (m.svc as unknown as { keptDisks: unknown }).keptDisks = { attachToBox: jest.fn() };
    await expect(m.svc.attachExistingDisk(ctx, 'v-x', '/x')).rejects.toBeInstanceOf(NotFoundException);
    const bare = make();
    await expect(bare.svc.attachExistingDisk(ctx, 'v1', '/x')).rejects.toMatchObject({ status: 503 });
  });
});

// ── FEAT-003: Quarantine blocking + re-adoption ───────────────────────────────────────────────────────────────────
describe('MtVmOpsService — FEAT-003: quarantine blocks power ops, re-adopt restores management', () => {
  const QUARANTINED_VM = { ...VM, quarantinedAt: new Date('2026-07-01T00:00:00Z'), quarantineReason: 'tag-drift' };

  // ---- resolveLive quarantine gate: BEFORE the live ownership re-gate, ZERO Azure call ----
  it('resolveLive REFUSES a quarantined VM with 400 BEFORE any Azure read — no re-gate, no power write', async () => {
    const { svc, compute } = make({ vm: QUARANTINED_VM });
    await expect(svc.start(ctx, 'v1')).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.start(ctx, 'v1')).rejects.toThrow(/quarantined/);
    // ZERO Azure call of any kind: no re-gate read, no tag write, no power action
    expect(compute.getManagedVm).not.toHaveBeenCalled();
    expect(compute.casOverrideTag).not.toHaveBeenCalled();
    expect(compute.start).not.toHaveBeenCalled();
  });

  it('resolveLive quarantine gate fires BEFORE the live ownership re-gate (sooner failure, no Azure read)', async () => {
    const { svc, compute } = make({ vm: QUARANTINED_VM, managedTags: { managedBy: 'spot-gatekeeper', spotOrg: 'n' + 'b'.repeat(24) } });
    // even though the live tags ALSO would fail the org-tag check, the quarantine gate fires first
    await expect(svc.start(ctx, 'v1')).rejects.toThrow(/quarantined/);
    expect(compute.getManagedVm).not.toHaveBeenCalled(); // the re-gate never ran
  });

  it('resolveLive quarantine gate blocks EVERY power op: start/stop/clearOverride/setSchedule', async () => {
    const { svc, compute } = make({ vm: QUARANTINED_VM });
    await expect(svc.start(ctx, 'v1')).rejects.toThrow(/quarantined/);
    await expect(svc.stop(ctx, 'v1')).rejects.toThrow(/quarantined/);
    await expect(svc.clearOverride(ctx, 'v1')).rejects.toThrow(/quarantined/);
    await expect(svc.setSchedule(ctx, 'v1', { enabled: true, openUk: '08:00', closeUk: '18:00', days: [1, 2, 3, 4, 5] })).rejects.toThrow(/quarantined/);
    // ZERO Azure calls across all attempted ops
    expect(compute.getManagedVm).not.toHaveBeenCalled();
    expect(compute.casOverrideTag).not.toHaveBeenCalled();
    expect(compute.mergeScheduleTags).not.toHaveBeenCalled();
  });

  it('resolveLive quarantine gate blocks READS too: listDisks/listSnapshots/getNetwork', async () => {
    const { svc, disk, network, compute } = make({ vm: QUARANTINED_VM });
    await expect(svc.listDisks(ctx, 'v1')).rejects.toThrow(/quarantined/);
    await expect(svc.listSnapshots(ctx, 'v1')).rejects.toThrow(/quarantined/);
    await expect(svc.getNetwork(ctx, 'v1')).rejects.toThrow(/quarantined/);
    expect(compute.getManagedVm).not.toHaveBeenCalled();
    expect(disk.listDisks).not.toHaveBeenCalled();
    expect(network.describe).not.toHaveBeenCalled();
  });

  it('resolveLive ALLOWS a NON-quarantined VM (the gate does not block healthy VMs)', async () => {
    const { svc, compute } = make({ vm: { ...VM, quarantinedAt: null } });
    await svc.start(ctx, 'v1');
    expect(compute.getManagedVm).toHaveBeenCalled(); // the re-gate ran
    expect(compute.casOverrideTag).toHaveBeenCalled(); // the tag write ran
    expect(compute.start).toHaveBeenCalled(); // the power action ran
  });
});
