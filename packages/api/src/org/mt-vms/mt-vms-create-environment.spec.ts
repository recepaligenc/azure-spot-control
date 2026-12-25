import { BadRequestException, Logger, ServiceUnavailableException, ValidationPipe } from '@nestjs/common';
import { CreateServerDto } from './mt-vms.controller';
import { MtVmsService, toSafe } from './mt-vms.service';
import { MtVmProvisioner } from './mt-vm-provisioner';
import { createPayloadHash } from '../mt-box-templates/create-journey.service';
import { TAG } from '../../azure/vm-tags';
import type { OrgContext } from '../org.service';
import type { VmDoc } from '../repos/vms.repo';
import { MtIdleService } from '../mt-idle/mt-idle.service';

/**
 * UI-P1-003 wave 6 — the create wizard's two ADDITIVE, OPTIONAL fields on POST /mt/vms: `environment` (the purpose) and
 * `workloadType` (the M9 WorkloadType the answers describe). Route-level: the DTO under the app's own ValidationPipe
 * (whitelist + forbidNonWhitelisted), so an old client still passes and an unknown value is the standard 400 envelope.
 * Service-level: both land on the reservation row; `environment` comes back on the box; the live tag map carries it.
 */
const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }); // the same as app.setup.ts
const body = { name: 'devbox', accountId: 'a1', region: 'eastus', size: 'Standard_D2as_v5' };
const validate = (value: unknown) => pipe.transform(value, { type: 'body', metatype: CreateServerDto });

describe('POST /mt/vms body — environment + workloadType (additive, optional)', () => {
  it('happy: a body WITHOUT the new fields still passes, unchanged', async () => {
    const out = (await validate({ ...body })) as CreateServerDto;
    expect(out).toMatchObject(body);
    expect(out.environment).toBeUndefined();
    expect(out.workloadType).toBeUndefined();
  });

  it('happy: every listed environment and workload type is accepted and kept', async () => {
    for (const environment of ['dev', 'staging', 'prod', 'ci', 'ml']) {
      for (const workloadType of ['interactive', 'serving', 'k8s']) {
        const out = (await validate({ ...body, environment, workloadType })) as CreateServerDto;
        expect(out.environment).toBe(environment);
        expect(out.workloadType).toBe(workloadType);
      }
    }
  });

  it.each([
    ['an unknown environment', { environment: 'production' }, /environment must be one of dev, staging, prod, ci, ml/],
    ['an environment of the wrong type', { environment: 3 }, /environment must be one of/],
    ['an unknown workload type', { workloadType: 'dev' }, /workloadType must be one of interactive, serving, k8s/],
    ['a workload type list', { workloadType: ['serving'] }, /workloadType must be one of/],
  ])('400 with the standard error envelope: %s', async (_n, extra, message) => {
    const err = await validate({ ...body, ...extra }).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    const res = (err as BadRequestException).getResponse() as { statusCode: number; error: string; message: string[] };
    expect(res.statusCode).toBe(400);
    expect(res.error).toBe('Bad Request');
    expect(res.message.some((m) => message.test(m))).toBe(true);
  });
});

const ctx: OrgContext = { userId: 'u1', orgId: 'oeng', role: 'org-admin', subtreeIds: ['oeng'] };
const account = { _id: 'a1', orgId: 'oeng', subscriptionId: 'sub1', azureTenantId: 't1', source: 'sp-secret', spOrgNonce: 'n0123456789abcdef01234567', scopeRg: 'granted-rg' };

/** The create saga with its seams stubbed (the shape of mt-vms-create-saga.spec.ts): the stored row is what `get` returns. */
function make(opts: { idle?: unknown } = {}) {
  const stored: { pending?: Record<string, unknown> } = {};
  const repo = {
    findByName: jest.fn(async () => null),
    get: jest.fn(async (_c: unknown, id: string) => ({
      powerState: 'starting', desiredState: 'running', project: null, maxPrice: -1, ...stored.pending, _id: id, azureId: 'az',
    })),
    remove: jest.fn(async () => true),
    markProvisioned: jest.fn(async () => undefined),
    markCreateTimedOut: jest.fn(async () => undefined),
  };
  const accounts = { get: jest.fn(async () => account), stampCapability: jest.fn(async () => undefined) };
  const entitlement = { finishServerAdmission: jest.fn(), reserveServerSlot: jest.fn(async (_o: string, doc: Record<string, unknown>) => { stored.pending = doc; }) };
  const auditRepo = { append: jest.fn(async () => ({})) };
  const provisioner = { provision: jest.fn(async () => '/subscriptions/mock/resourceGroups/spot-rg/providers/Microsoft.Compute/virtualMachines/devbox') };
  // positions 6–14 (settings … journey) stay unwired; the M9 workload service is the 15th, appended last
  const svc = new MtVmsService(repo as never, accounts as never, entitlement as never, auditRepo as never, provisioner as never,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, opts.idle as never);
  return { svc, stored, provisioner, repo, entitlement };
}
const spec = { accountId: 'a1', name: 'devbox', region: 'eastus', size: 'Standard_D2as_v5', maxPrice: -1 };

describe('MtVmsService.createServer — environment + workloadType', () => {
  it('happy (with): both are stored on the reservation row, handed to the provisioner, and the box answers its environment', async () => {
    const { svc, stored, provisioner } = make({ idle: { putWorkload: jest.fn(async () => undefined) } }); // a named workload needs the M9 service
    const out = await svc.createServer(ctx, { ...spec, environment: 'staging', workloadType: 'serving' } as never);
    expect(stored.pending).toMatchObject({ environment: 'staging', workloadType: 'serving' });
    expect(provisioner.provision).toHaveBeenCalledWith(ctx, expect.anything(), expect.objectContaining({ environment: 'staging' }), expect.any(String), expect.any(Function));
    expect(out.environment).toBe('staging');
    // the recorded workload is NOT the M9 display mirror: `workload` stays the worker's to write
    expect(stored.pending).not.toHaveProperty('workload');
  });

  it('happy (without): a create that names neither writes neither, and the box carries no environment', async () => {
    const { svc, stored } = make();
    const out = await svc.createServer(ctx, spec as never);
    expect(stored.pending).not.toHaveProperty('environment');
    expect(stored.pending).not.toHaveProperty('workloadType');
    expect(out).not.toHaveProperty('environment');
  });

  it('toSafe projects a stored environment and omits an absent one', () => {
    const row = { _id: 'v1', orgId: 'oeng', accountId: 'a1', azureId: 'az', name: 'b', resourceGroup: 'rg', region: 'eastus', size: 'Standard_D2as_v5', priority: 'spot', maxPrice: -1, powerState: 'running', desiredState: 'running', project: null, tagsJson: null, lastSeenAt: new Date() } as VmDoc;
    expect(toSafe({ ...row, environment: 'prod' }).environment).toBe('prod');
    expect(toSafe(row)).not.toHaveProperty('environment');
  });

  it('the journaled payload hash includes them (another purpose is another request); old payloads keep their hash', () => {
    expect(createPayloadHash({ ...spec, environment: 'dev' })).not.toBe(createPayloadHash({ ...spec, environment: 'prod' }));
    expect(createPayloadHash({ ...spec, workloadType: 'k8s' })).not.toBe(createPayloadHash({ ...spec, workloadType: 'serving' }));
    expect(createPayloadHash({ ...spec, environment: undefined })).toBe(createPayloadHash(spec));
  });
});

/**
 * The REAL M9 service over an in-memory idle_state collection (no Mongo): the same `putWorkload` the box page's "Workload type"
 * card reaches through PUT /mt/idle/vms/:id/workload, and the same effective-workload read the worker mirrors from.
 */
function realIdle(rowOf: () => Record<string, unknown> | undefined) {
  const docs = new Map<string, Record<string, unknown>>();
  const state = {
    findOne: async (f: { _id: string }) => docs.get(f._id) ?? null,
    updateOne: async (f: { _id: string }, u: { $set?: Record<string, unknown>; $setOnInsert?: Record<string, unknown>; $inc?: Record<string, number> }, o?: { upsert?: boolean }) => {
      const cur = docs.get(f._id);
      if (!cur && !o?.upsert) return { matchedCount: 0, modifiedCount: 0 };
      const next: Record<string, unknown> = { ...(cur ?? { _id: f._id, ...u.$setOnInsert }), ...u.$set };
      for (const [k, n] of Object.entries(u.$inc ?? {})) next[k] = ((next[k] as number | undefined) ?? 0) + n;
      docs.set(f._id, next);
      return { matchedCount: cur ? 1 : 0, modifiedCount: 1 };
    },
  };
  const store = { for: (orgId: string) => ({ orgId, state: () => state, policy: () => ({ findOne: async () => null }), signals: () => ({}) }) };
  const vms = { get: jest.fn(async (_c: unknown, id: string) => { const r = rowOf(); return r ? { ...r, _id: id } : null; }) };
  const audit = { append: jest.fn(async () => undefined) };
  const events = { emit: jest.fn() };
  return { svc: new MtIdleService(store as never, vms as never, audit as never, events as never, () => Date.parse('2026-12-05T10:00:00Z')), audit };
}

describe('MtVmsService.createServer — a named workloadType becomes the box\'s M9 workload (the same write as the Workload type card)', () => {
  const rowIdOf = (repo: ReturnType<typeof make>['repo']) => (repo.markProvisioned.mock.calls[0] as unknown[])[1] as string;

  it('happy: a box created as interactive IS interactive in M9 from birth (not the serving default), written after the box exists', async () => {
    let row: Record<string, unknown> | undefined;
    const idle = realIdle(() => row);
    const put = jest.spyOn(idle.svc, 'putWorkload');
    const m = make({ idle: idle.svc });
    m.entitlement.reserveServerSlot.mockImplementation(async (_o: string, doc: Record<string, unknown>) => { m.stored.pending = doc; row = doc; });
    const out = await m.svc.createServer(ctx, { ...spec, workloadType: 'interactive' } as never);
    const id = rowIdOf(m.repo);
    expect(out).not.toHaveProperty('workloadNotApplied'); // applied → nothing to tell
    expect(put).toHaveBeenCalledWith(ctx, id, 'interactive');
    expect(put.mock.invocationCallOrder[0]).toBeGreaterThan(m.repo.markProvisioned.mock.invocationCallOrder[0]); // the box exists first
    expect(await idle.svc.getEffectiveWorkloadForMirror(ctx, id)).toBe('interactive'); // what the worker mirrors into VmDoc.workload
    expect(idle.audit.append).toHaveBeenCalledWith(ctx, expect.objectContaining({ action: 'idle-policy-changed', detail: `vm ${id} workload interactive` }));
  });

  it('happy (without): a create that names no workload type writes none — the box keeps the M9 default', async () => {
    let row: Record<string, unknown> | undefined;
    const idle = realIdle(() => row);
    const put = jest.spyOn(idle.svc, 'putWorkload');
    const m = make({ idle: idle.svc });
    m.entitlement.reserveServerSlot.mockImplementation(async (_o: string, doc: Record<string, unknown>) => { m.stored.pending = doc; row = doc; });
    await m.svc.createServer(ctx, spec as never);
    expect(put).not.toHaveBeenCalled();
    expect(await idle.svc.getEffectiveWorkloadForMirror(ctx, rowIdOf(m.repo))).toBe('serving');
  });

  it('a workload type that cannot be applied (no M9 service wired) is refused BEFORE anything is reserved — never silently dropped', async () => {
    const m = make();
    await expect(m.svc.createServer(ctx, { ...spec, workloadType: 'serving' } as never)).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(m.entitlement.reserveServerSlot).not.toHaveBeenCalled();
    expect(m.provisioner.provision).not.toHaveBeenCalled();
  });

  it('a failed workload write after the box exists is logged loudly, answered as workloadNotApplied, and does not fail the create', async () => {
    const err = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    try {
      const idle = { putWorkload: jest.fn(async () => { throw new Error('idle store down'); }) };
      const m = make({ idle });
      const out = await m.svc.createServer(ctx, { ...spec, workloadType: 'k8s' } as never);
      expect(out.name).toBe('devbox');
      // …and the person is TOLD (additive response field): the box keeps the default until the type is set on its page
      expect(out.workloadNotApplied).toEqual({ requested: 'k8s', reason: 'the workload type could not be saved' });
      expect(err).toHaveBeenCalledWith(expect.stringMatching(/applying workload type k8s failed \(idle store down\)/));
    } finally {
      err.mockRestore();
    }
  });
});

describe('MtVmProvisioner — the live tag map carries the environment (ARM mocked, no Azure call)', () => {
  const ED = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIB3BJ2mZ4pYQZ7f8Q2n9X1o5T6u7v8w9x0y1z2A3b4C5 dev@laptop';
  const liveSpec = { ...spec, sshPublicKey: ED, sshSourceCidr: '203.0.113.7/32', osDiskGb: 64, dataDiskGb: 0, publicIp: true, provisionMode: 'live' };
  const VM_ARM_ID = '/subscriptions/sub1/resourceGroups/granted-rg/providers/Microsoft.Compute/virtualMachines/devbox';
  const OS_DISK_ID = '/subscriptions/sub1/resourceGroups/granted-rg/providers/Microsoft.Compute/disks/devbox-osdisk';
  function makeProvisioner() {
    const creds = { toAccountRef: jest.fn(async () => ({ subscriptionId: 'sub1', tenantId: 't1', source: 'sp', scopeRg: 'granted-rg', spClientId: 'c1', spSecret: 's' })) };
    const compute = { vmExists: jest.fn(async () => false), createSpotVm: jest.fn(async () => ({ id: VM_ARM_ID, vmId: 'vm-guid-1', osDiskId: OS_DISK_ID })), deleteVm: jest.fn() };
    const network = {
      ensureVnetSubnet: jest.fn(async () => '/subscriptions/sub1/resourceGroups/granted-rg/providers/Microsoft.Network/virtualNetworks/spot-vnet/subnets/default'),
      createNsgWithSshRule: jest.fn(async () => 'nsg'), createNic: jest.fn(async () => 'nic'), attachPublicIp: jest.fn(async () => ({ created: true })),
      deleteNic: jest.fn(), deletePublicIp: jest.fn(), deleteNsg: jest.fn(),
    };
    const disks = { attachDisk: jest.fn(), deleteDisk: jest.fn(), attachExistingDisk: jest.fn() };
    const identityReads = { readVm: jest.fn(async () => ({ vmId: 'vm-guid-1', osDisk: { id: OS_DISK_ID } })), readResource: jest.fn(async () => ({ instanceId: 'os-uid-1', attachedTo: VM_ARM_ID })) };
    const p = new MtVmProvisioner(creds as never, compute as never, network as never, disks as never, identityReads as never);
    return { p, compute };
  }
  const tagsOf = (compute: { createSpotVm: jest.Mock }) => ((compute.createSpotVm.mock.calls[0] as unknown[])[1] as { tags: Record<string, string> }).tags;
  beforeEach(() => { process.env.IDLEZERO_ALLOW_LIVE_CREATE = '1'; process.env.ALLOW_LIVE_VM_CREATE = 'true'; });
  afterEach(() => { delete process.env.IDLEZERO_ALLOW_LIVE_CREATE; delete process.env.ALLOW_LIVE_VM_CREATE; });

  it('writes environment=<purpose> beside the existing create tags', async () => {
    const { p, compute } = makeProvisioner();
    await p.provision(ctx, account as never, { ...liveSpec, environment: 'ci' } as never, 'v1');
    const tags = tagsOf(compute);
    expect(tags[TAG.environment]).toBe('ci');
    expect(tags[TAG.spotCreateId]).toBe('v1'); // the existing create tags are untouched
    expect(tags[TAG.manualOverride]).toBe('run');
  });

  it('writes no environment tag when the request had none', async () => {
    const { p, compute } = makeProvisioner();
    await p.provision(ctx, account as never, liveSpec as never, 'v2');
    expect(tagsOf(compute)).not.toHaveProperty(TAG.environment);
  });
});
