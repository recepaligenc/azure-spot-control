import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { CreateServerDto } from './mt-vms.controller';
import { MtVmsService } from './mt-vms.service';
import { MtVmOpsService } from './mt-vmops.service';
import { createPayloadHash } from '../mt-box-templates/create-journey.service';
import { MtDomainsService } from '../mt-domains/mt-domains.service';
import { FakeDomainsStore, FakeDomainRegistry, FakeHostRegistryGlobal, FakeResolver, fakeAudit, fakeAccounts, fakeVms } from '../mt-domains/test-fakes';
import { InProcessDomainEvents } from '../mt-domains/domain-events';
import type { BoxAddressPort } from '../mt-domains/box-address.port';
import type { OrgContext } from '../org.service';
import { updatedInstallationGuard } from '../new-names/test-fakes';

/**
 * UI-F-008 — the wake address at create (`address: { domainId }` on POST /mt/vms). Route-level: the DTO under the app's own
 * ValidationPipe. Service-level: the create saga with its seams stubbed, mapping through the REAL MtDomainsService (over the
 * in-memory domain fakes) behind the same thin port adapter MtBoxAddressModule provides — so mapBox's own guards run.
 */
const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }); // the same as app.setup.ts
const body = { name: 'devbox', accountId: 'a1', region: 'eastus', size: 'Standard_D2as_v5' };
const validate = (value: unknown) => pipe.transform(value, { type: 'body', metatype: CreateServerDto });

describe('POST /mt/vms body — address (additive, optional)', () => {
  it('400 before anything is created: a domainId that is not a domain id', async () => {
    const err = await validate({ ...body, address: { domainId: 'd1; drop' } }).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    const res = (err as BadRequestException).getResponse() as { statusCode: number; message: string[] };
    expect(res.statusCode).toBe(400);
    expect(res.message.some((m) => /domainId must be a domain id/.test(m))).toBe(true);
  });
});

const admin: OrgContext = { userId: 'u1', orgId: 'oeng', role: 'org-admin', subtreeIds: ['oeng'] };
const account = { _id: 'a1', orgId: 'oeng', subscriptionId: 'sub1', azureTenantId: 't1', source: 'sp-secret', spOrgNonce: 'n0123456789abcdef01234567', scopeRg: 'granted-rg' };
const spec = { accountId: 'a1', name: 'devbox', region: 'eastus', size: 'Standard_D2as_v5', maxPrice: -1 };
const AZ = '/subscriptions/sub1/resourceGroups/granted-rg/providers/Microsoft.Compute/virtualMachines/devbox';
const RID = '3f2b8c1e-4d5a-4b6c-8d7e-000000000008';

/**
 * The real Domains service over the in-memory fakes, the created box in its org's VM mirror, and one verified domain on `a1`.
 * `mirror` is the org's VM mirror as the Domains service reads it (a test that deletes the box removes it from there).
 */
async function domainsWithVerifiedDomain(mirror: Array<{ azureId: string; accountId: string }> = [{ azureId: AZ, accountId: 'a1' }]) {
  const resolver = new FakeResolver();
  const hosts = new FakeHostRegistryGlobal();
  const store = new FakeDomainsStore();
  const audit = fakeAudit();
  const domains = new MtDomainsService(
    store as never, new FakeDomainRegistry() as never, hosts as never, resolver as never, new InProcessDomainEvents() as never,
    audit as never, fakeAccounts({ oeng: ['a1'] }) as never, fakeVms({ oeng: mirror }) as never,
    { hmacKey: 'a-server-side-hmac-key-at-least-32-bytes-long-xx', ourCa: 'letsencrypt.org', activatorTarget: 'activator.example.net', now: () => Date.now(), newId: () => 'd' + randomBytes(12).toString('hex') },
    { getByHost: jest.fn(async () => null) } as never,
    undefined, updatedInstallationGuard(),
  );
  const d = await domains.register(admin, { domain: 'acme.dev', accountId: 'a1' });
  const ch = await domains.issueChallenge(admin, d.id);
  resolver.txtByName[ch.recordName] = { txt: [ch.recordValue], ok: true };
  await domains.verify(admin, d.id, 'corr-1');
  // the adapter MtBoxAddressModule provides
  const port: BoxAddressPort = {
    ensure: (c, id, sub, boxAzureId) => domains.ensureBoxAddress(c, id, sub, boxAzureId),
    release: (c, boxAzureId) => domains.releaseBoxAddresses(c, boxAzureId),
  };
  return { domains, domainId: d.id, port, store, hosts, audit, mapBox: jest.spyOn(domains, 'mapBox'), ensure: jest.spyOn(port, 'ensure'), release: jest.spyOn(port, 'release') };
}

/** The create saga with its seams stubbed (the shape of mt-vms-create-idle.spec.ts); the journal is the 14th, the port the 16th. */
function make(port: BoxAddressPort | undefined, journey?: Record<string, jest.Mock>, azureId = AZ) {
  const rows = new Map<string, Record<string, unknown>>();
  const repo = {
    findByName: jest.fn(async () => null),
    get: jest.fn(async (_c: unknown, id: string) => {
      const r = rows.get(id);
      return r ? { powerState: 'starting', desiredState: 'running', project: null, maxPrice: -1, ...r, _id: id } : null;
    }),
    remove: jest.fn(async () => true),
    markProvisioned: jest.fn(async (_c: unknown, id: string, azureId: string) => { rows.set(id, { ...rows.get(id), azureId }); }),
    markCreateTimedOut: jest.fn(async () => undefined),
  };
  const accounts = { get: jest.fn(async () => account), stampCapability: jest.fn(async () => undefined) };
  const entitlement = { finishServerAdmission: jest.fn(), reserveServerSlot: jest.fn(async (_o: string, doc: Record<string, unknown>) => { rows.set(doc._id as string, doc); }) };
  const auditRepo = { append: jest.fn(async () => ({})) };
  const provisioner = { provision: jest.fn(async () => azureId) };
  const svc = new MtVmsService(repo as never, accounts as never, entitlement as never, auditRepo as never, provisioner as never,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, journey as never, undefined, port as never);
  return { svc, repo, provisioner };
}

describe('MtVmsService.createServer — the wake address is mapped once the box exists (UI-F-008)', () => {
  it('happy: maps <name>.<domain> through the port with the CALLER\'s ctx, after the box exists, and answers address.host', async () => {
    const dm = await domainsWithVerifiedDomain();
    const m = make(dm.port);
    const out = await m.svc.createServer(admin, { ...spec, address: { domainId: dm.domainId } } as never);
    expect(out.address).toEqual({ host: 'devbox.acme.dev' });
    expect(out).not.toHaveProperty('addressNotMapped');
    expect(dm.ensure).toHaveBeenCalledWith(admin, dm.domainId, 'devbox', AZ);
    expect(dm.mapBox).toHaveBeenCalledWith(admin, dm.domainId, { sub: 'devbox', boxAzureId: AZ });
    expect(dm.ensure.mock.invocationCallOrder[0]).toBeGreaterThan(m.repo.markProvisioned.mock.invocationCallOrder[0]); // the box exists first
    expect(await dm.store.repo('oeng').boxMappings().findOne({ _id: 'devbox.acme.dev' })).toMatchObject({ boxAzureId: AZ, accountId: 'a1' });
  });

  it('host taken: the host is held in another organisation — the box is still created and addressNotMapped says host-taken', async () => {
    const dm = await domainsWithVerifiedDomain();
    await dm.hosts.tryClaim('devbox.acme.dev', 'oOther', 'dOther');
    const m = make(dm.port);
    const out = await m.svc.createServer(admin, { ...spec, address: { domainId: dm.domainId } } as never);
    expect(out.name).toBe('devbox');
    expect(m.provisioner.provision).toHaveBeenCalledTimes(1);
    expect(out.addressNotMapped).toEqual({ domainId: dm.domainId, reason: 'host-taken' });
    expect(out).not.toHaveProperty('address');
  });

  it('replay: the same requestId answers the same address.host, with no second mapBox', async () => {
    const dm = await domainsWithVerifiedDomain();
    let firstBox: string | null = null;
    const journey = {
      replay: jest.fn(async () => (firstBox ? { deduplicated: true, boxId: firstBox } : null)),
      progressPort: jest.fn(() => ({ port: true })),
      newProgress: jest.fn((x: unknown) => ({ requested: x, intended: [], verified: [], operations: [] })),
      settleCreated: jest.fn(async () => ({ complete: true })),
    };
    const m = make(dm.port, journey);
    const req = { ...spec, requestId: RID, address: { domainId: dm.domainId } };
    const first = await m.svc.createServer(admin, req as never);
    firstBox = first.id;
    const again = await m.svc.createServer(admin, req as never);
    expect(again).toMatchObject({ id: first.id, deduplicated: true, address: { host: 'devbox.acme.dev' } });
    expect(first.address).toEqual({ host: 'devbox.acme.dev' });
    expect(m.provisioner.provision).toHaveBeenCalledTimes(1);
    expect(dm.ensure).toHaveBeenCalledTimes(2); // the replay ran the same rule…
    expect(dm.mapBox).toHaveBeenCalledTimes(1); // …and the pre-read answered it
  });

  it('mapBox throws after the mapping is stored (its audit append fails after the commit) — the answer is still address.host', async () => {
    const dm = await domainsWithVerifiedDomain();
    dm.audit.append.mockRejectedValueOnce(new Error('audit store down'));
    const m = make(dm.port);
    const out = await m.svc.createServer(admin, { ...spec, address: { domainId: dm.domainId } } as never);
    await expect(dm.mapBox.mock.results[0].value).rejects.toThrow('audit store down'); // mapBox did fail…
    expect(out.address).toEqual({ host: 'devbox.acme.dev' }); // …after it had stored the mapping, which the read-back found
    expect(out).not.toHaveProperty('addressNotMapped');
  });

  it('the journaled payload hash includes the address; an omitted one keeps the old hash', () => {
    expect(createPayloadHash({ ...spec, address: { domainId: 'd' + 'a'.repeat(24) } })).not.toBe(createPayloadHash({ ...spec, address: { domainId: 'd' + 'b'.repeat(24) } }));
    expect(createPayloadHash({ ...spec, address: undefined })).toBe(createPayloadHash(spec));
  });
});

describe('MtVmOpsService.deleteVm — a deleted box gives up its wake address (UI-F-011)', () => {
  it('happy: deleting a mock box with a mapped address unmaps it through the port; a create of the same name then answers address.host', async () => {
    const MOCK_AZ = '/subscriptions/mock/resourceGroups/spot-rg/providers/Microsoft.Compute/virtualMachines/vabc';
    const mirror = [{ azureId: MOCK_AZ, accountId: 'a1' }];
    const dm = await domainsWithVerifiedDomain(mirror);
    const first = await make(dm.port, undefined, MOCK_AZ).svc.createServer(admin, { ...spec, address: { domainId: dm.domainId } } as never);
    expect(first.address).toEqual({ host: 'devbox.acme.dev' });

    // the mock-box delete: no Azure, the record goes (the mirror the Domains service reads goes with it), then the address
    const vms = {
      get: jest.fn(async (_c: unknown, id: string) => ({ _id: id, orgId: 'oeng', accountId: 'a1', azureId: MOCK_AZ, name: 'devbox' })),
      remove: jest.fn(async () => { mirror.splice(0, 1); return true; }),
    };
    const ops = new MtVmOpsService(
      vms as never, { get: jest.fn(async () => account) } as never, undefined as never, undefined as never, undefined as never, undefined as never,
      { append: jest.fn(async () => ({})) } as never, undefined as never, undefined as never, undefined as never, undefined as never, undefined as never,
      undefined as never, undefined as never, undefined, undefined, undefined, undefined as never, undefined, undefined, undefined, dm.port,
    );
    await expect(ops.deleteVm(admin, first.id, {})).resolves.toBeNull();
    expect(dm.release).toHaveBeenCalledWith(admin, MOCK_AZ);
    expect(dm.release.mock.invocationCallOrder[0]).toBeGreaterThan(vms.remove.mock.invocationCallOrder[0]); // after the record is gone
    expect(await dm.store.repo('oeng').boxMappings().findOne({ _id: 'devbox.acme.dev' })).toBeNull();
    expect(dm.hosts.rows.has('devbox.acme.dev')).toBe(false);

    mirror.push({ azureId: MOCK_AZ, accountId: 'a1' }); // the re-created box in the mirror
    const again = await make(dm.port, undefined, MOCK_AZ).svc.createServer(admin, { ...spec, address: { domainId: dm.domainId } } as never);
    expect(again.address).toEqual({ host: 'devbox.acme.dev' });
    expect(again).not.toHaveProperty('addressNotMapped');
  });
});
