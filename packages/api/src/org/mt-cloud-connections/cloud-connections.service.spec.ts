import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ForbiddenException } from '@nestjs/common';
import { CloudConnectionsService } from './cloud-connections.service';
import { CloudConnectionsRepo, type CloudConnectionDoc, type GcpSigningBinding } from './cloud-connections.repo';
import type { OrgService, OrgContext } from '../org.service';
import type { CloudConnectionFactory } from '../../providers/cloud-connection-factory';
import type { AwsLiveSdk } from '../../providers/aws/aws-live-sdk';
import type { GcpWorkloadAssertion } from '../../providers/gcp/gcp-workload-assertion.port';
import type { ConnectionArtifactsService } from '../mt-onboarding/connection-artifacts.service';
import type { MongoAuditRepo } from '../repos/audit.repo';
import type { CloudInventoryV1, CloudVmDetailsV1 } from '../../../../contracts/src/cloud-connections';
import { updatedInstallationGuard } from '../new-names/test-fakes';

const ctx: OrgContext = { orgId: 'org1', userId: 'u1', role: 'org-admin', subtreeIds: ['org1'] };
const id = 'cc' + '1'.repeat(24);
const resource = 'arn:aws:ec2:eu-west-1:123456789012:instance/i-123abc';
const details = (doc: CloudConnectionDoc, resourceId = resource): CloudVmDetailsV1 => ({ connectionId: doc._id, generation: doc.generation, provider: doc.provider, id: resourceId, name: 'vm', location: 'eu-west-1', state: 'running', machineType: null, provisioning: 'unknown', rootStorage: 'unknown', localStorage: 'unknown', asOf: new Date().toISOString(), management: { power: 'not-enabled', eligibility: 'not-assessed' } });
const empty = (): CloudInventoryV1 => ({ complete: true, resources: [], errors: [], asOf: new Date().toISOString() });
function harness() {
  let counter = 0;
  const docs = new Map<string, CloudConnectionDoc>();
  const base: CloudConnectionDoc = { _id: id, orgId: ctx.orgId, name: 'test', provider: 'aws', scopeId: '123456789012', regions: ['eu-west-1'], generation: 1,
    status: 'pending', createdAt: new Date(), verifiedAt: null, firstInventoryAt: null, errorCode: null,
    aws: { roleArn: 'arn:aws:iam::123456789012:role/customer', externalId: 'never-expose-this', vendorPrincipal: 'arn:aws:iam::987654321098:role/vendor' } };
  docs.set(`${ctx.orgId}:${id}`, structuredClone(base));
  const repo = {
    newId: jest.fn(() => 'cc' + (++counter).toString(16).padStart(24, '0')),
    list: jest.fn(async (c: OrgContext) => [...docs.values()].filter(d => d.orgId === c.orgId).map(d => structuredClone(d))),
    get: jest.fn(async (c: OrgContext, key: string) => { const d = docs.get(`${c.orgId}:${key}`); return d ? structuredClone(d) : null; }),
    insert: jest.fn(async (c: OrgContext, d: CloudConnectionDoc) => { docs.set(`${c.orgId}:${d._id}`, structuredClone(d)); }),
    active: jest.fn(async (c: OrgContext, key: string, generation: number) => { const d = docs.get(`${c.orgId}:${key}`); return !!d && d.generation === generation && d.status !== 'disconnected'; }),
    recordResult: jest.fn(async (c: OrgContext, snapshot: CloudConnectionDoc, ok: boolean, code: string | null) => {
      const d = docs.get(`${c.orgId}:${snapshot._id}`); if (!d || d.generation !== snapshot.generation || d.status === 'disconnected') return false;
      d.status = ok ? 'connected' : 'error'; d.errorCode = code;
      if (ok) { d.verifiedAt = new Date(); d.firstInventoryAt ??= new Date(); } return true;
    }),
    disconnect: jest.fn(async (c: OrgContext, key: string) => { const d = docs.get(`${c.orgId}:${key}`); if (d && d.status !== 'disconnected') { d.status = 'disconnected'; d.generation++; } }),
    bindLegacySigningKey: jest.fn(),
    promoteSigningKey: jest.fn(async (c: OrgContext, snapshot: CloudConnectionDoc, binding: GcpSigningBinding) => {
      const d = docs.get(`${c.orgId}:${snapshot._id}`);
      if (!d?.gcp || d.generation !== snapshot.generation || d.status === 'disconnected') return null;
      d.gcp.signingKey = binding; d.generation++; d.status = 'connected'; d.verifiedAt = binding.verifiedAt;
      d.firstInventoryAt ??= binding.verifiedAt; return structuredClone(d);
    }),
  };
  const factory = { vm: jest.fn(async (doc: CloudConnectionDoc, resourceId: string): Promise<CloudVmDetailsV1> => details(doc, resourceId)), inventory: jest.fn(async (): Promise<CloudInventoryV1> => empty()), verifyGcpSigningKey: jest.fn(async (): Promise<CloudInventoryV1> => empty()) };
  const aws = { configured: jest.fn(() => true), vendorPrincipal: jest.fn(() => 'arn:aws:iam::987654321098:role/vendor') };
  const assertion = { defaultBinding: jest.fn(() => ({kid:'old',jwkThumbprint:'old-thumb',verifiedAt:null,source:'created'})), bindingAvailable: jest.fn(() => true), configured: jest.fn(() => true), issuer: jest.fn(() => 'https://gateway.test/oidc/cloud'), publicJwks: jest.fn(() => ({ keys: [] })),
    metadata: jest.fn(() => ({ jwksDigest: 'd'.repeat(64) })), candidate: jest.fn(() => ({ kid: 'next', jwkThumbprint: 'next-thumb', publicDigest: 'd'.repeat(64) })) };
  const artifacts = { artifact: jest.fn(async (doc: CloudConnectionDoc) => ({ provider: doc.provider })) };
  const audit = { append: jest.fn(async (_c: OrgContext, _entry: { action: string; detail: string; providerEventId?: string }) => undefined) };
  const orgs = {resolveContext:jest.fn(async()=>ctx)};
  const service = new CloudConnectionsService(repo as unknown as CloudConnectionsRepo, factory as unknown as CloudConnectionFactory, aws as unknown as AwsLiveSdk,
    assertion as unknown as GcpWorkloadAssertion, artifacts as unknown as ConnectionArtifactsService, audit as unknown as MongoAuditRepo, orgs as unknown as OrgService, updatedInstallationGuard());
  return { service, repo, factory, aws, assertion, artifacts, audit, docs, base, orgs };
}
describe('live cloud connection lifecycle and tenant boundary', () => {
  it('generates a fresh trust secret per AWS connection and exposes only safe metadata', async () => {
    const h = harness();
    const first = await h.service.create(ctx, { provider: 'aws', name: 'One', accountId: '123456789012', regions: ['eu-west-1', 'eu-west-1'] });
    const second = await h.service.create(ctx, { provider: 'aws', name: 'Two', accountId: '123456789012', regions: ['eu-west-1'] });
    const a = h.docs.get(`${ctx.orgId}:${first.id}`)!, b = h.docs.get(`${ctx.orgId}:${second.id}`)!;
    expect(a.aws!.externalId).toMatch(/^[a-f0-9]{64}$/); expect(a.aws!.externalId).not.toBe(b.aws!.externalId);
    expect(a.aws!.roleArn).toContain(first.id); expect(a.regions).toEqual(['eu-west-1']);
    expect(JSON.stringify(first)).not.toContain(a.aws!.externalId);
    expect(first.capabilities).toEqual({ inventory: true, power: false, cost: false, automation: false });
    expect(h.audit.append).toHaveBeenCalledWith(ctx, expect.objectContaining({ action: 'cloud.connection.started' }));
  });
  it('derives a GCP service account, audience and per-organization subject without accepting identity overrides', async () => {
    const h = harness(); const result = await h.service.create(ctx, { provider: 'gcp', name: 'Google', projectId: 'customer-project', projectNumber: '123456789012' });
    const doc = h.docs.get(`${ctx.orgId}:${result.id}`)!;
    expect(doc.gcp).toMatchObject({ subject: `${ctx.orgId}:${result.id}`, issuer: 'https://gateway.test/oidc/cloud', projectNumber: '123456789012' });
    expect(doc.gcp!.serviceAccount).toMatch(/^idlezero-inv-[a-f0-9]+@customer-project\.iam\.gserviceaccount\.com$/);
    expect(doc.gcp!.audience).toContain('/projects/123456789012/locations/global/workloadIdentityPools/');
  });
  it.each(['cn-north-1', 'us-gov-west-1', 'not-a-region'])('rejects unsupported/malformed AWS region %s before persistence', async region => {
    const h = harness(); await expect(h.service.create(ctx, { provider: 'aws', name: 'bad', accountId: '123456789012', regions: [region] })).rejects.toThrow();
    expect(h.repo.insert).not.toHaveBeenCalled();
  });
  it('cross-organization list/read/setup/disconnect cannot see or mutate another connection', async () => {
    const h = harness(), other = { ...ctx, orgId: 'org2', userId: 'u2', subtreeIds: ['org2'] };
    expect(await h.service.list(other)).toEqual([]);
    await expect(h.service.verify(other, id)).rejects.toMatchObject({ status: 404 });
    await expect(h.service.artifact(other, id)).rejects.toMatchObject({ status: 404 });
    await expect(h.service.disconnect(other, id)).rejects.toMatchObject({ status: 404 });
    expect(h.factory.inventory).not.toHaveBeenCalled(); expect(h.repo.disconnect).not.toHaveBeenCalled();
  });
  it('empty successful inventory establishes connection and retries one stable first-inventory event id', async () => {
    const h = harness();
    expect(await h.service.verify(ctx, id)).toMatchObject({ connection: { status: 'connected' }, inventory: { complete: true, resources: [] } });
    await h.service.inventory(ctx, id); await h.service.verify(ctx, id);
    const events = h.audit.append.mock.calls.filter(([, e]) => e.action === 'cloud.connection.first-inventory');
    expect(events).toHaveLength(3);
    expect(new Set(events.map(([, e]) => e.providerEventId))).toEqual(new Set([`${id}:first-inventory`]));
    expect(h.docs.get(`${ctx.orgId}:${id}`)!.firstInventoryAt).toBeInstanceOf(Date);
  });
  it('partial inventory cannot claim connection completion or first-inventory success', async () => {
    const h = harness(); h.factory.inventory.mockResolvedValue({ ...empty(), complete: false, errors: [{ scope: 'region', code: 'permission-denied' }] });
    const result = await h.service.verify(ctx, id);
    expect(result.connection).toMatchObject({ status: 'error', firstInventoryAt: null, errorCode: 'partial-inventory' });
    expect(h.audit.append).not.toHaveBeenCalled();
  });
  it('disconnect during an in-flight provider read invalidates its generation and discards the result', async () => {
    const h = harness(); let release!: (result: CloudInventoryV1) => void, entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    h.factory.inventory.mockImplementation(() => { entered(); return new Promise(resolve => { release = resolve; }); });
    const pending = h.service.verify(ctx, id); await started;
    await h.service.disconnect(ctx, id); release(empty());
    await expect(pending).rejects.toMatchObject({ status: 409 });
    expect(h.docs.get(`${ctx.orgId}:${id}`)).toMatchObject({ status: 'disconnected', generation: 2, firstInventoryAt: null });
    expect(h.audit.append.mock.calls.some(([, e]) => e.action === 'cloud.connection.first-inventory')).toBe(false);
  });
  it('coalescing limits reject a concurrent check without starting a second provider request', async () => {
    const h = harness(); let release!: (result: CloudInventoryV1) => void, entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    h.factory.inventory.mockImplementation(() => { entered(); return new Promise(resolve => { release = resolve; }); });
    const pending = h.service.verify(ctx, id); await started;
    await expect(h.service.verify(ctx, id)).rejects.toMatchObject({ status: 409 });
    expect(h.factory.inventory).toHaveBeenCalledTimes(1); release(empty()); await pending;
    h.factory.inventory.mockResolvedValue(empty()); await h.service.verify(ctx, id);
  });
  it('provider errors are sanitized and readiness rejects an unusable configured signing key', async () => {
    const h = harness(); h.factory.inventory.mockRejectedValue(new ForbiddenException('secret-access-token must never leak'));
    await expect(h.service.verify(ctx, id)).rejects.toMatchObject({ response: { code: 'provider-refused' } });
    expect(JSON.stringify(h.audit.append.mock.calls)).not.toContain('secret-access-token');
    h.assertion.publicJwks.mockImplementation(() => { throw new Error('private key malformed'); });
    expect(h.service.readiness().gcp).toEqual({ configured: false, reason: 'issuer-unconfigured' });
  });
  it('readiness reports when the app AWS certificate ends', () => {
    const cert = join(__dirname, '../../providers/aws/__fixtures__/client-certificate.pem'), before = process.env.AWS_IDENTITY_CERTIFICATE_FILE;
    process.env.AWS_IDENTITY_CERTIFICATE_FILE = cert;
    try { expect(harness().service.readiness().aws).toEqual({ configured: true, reason: null, certificateExpiresAt: new Date(new X509Certificate(readFileSync(cert)).validTo).toISOString() }); }
    finally { if (before === undefined) delete process.env.AWS_IDENTITY_CERTIFICATE_FILE; else process.env.AWS_IDENTITY_CERTIFICATE_FILE = before; }
  });
  it('a transient audit failure must not permanently lose the first-inventory metric on retry', async () => {
    const h = harness(); let fail = true; const delivered: string[] = [];
    h.audit.append.mockImplementation(async (_c, entry) => {
      if (entry.action === 'cloud.connection.first-inventory' && fail) { fail = false; throw new Error('audit unavailable'); }
      delivered.push(entry.action);
    });
    expect(await h.service.verify(ctx, id)).toMatchObject({ connection: { status: 'connected', errorCode: null }, inventory: { complete: true } });
    await h.service.verify(ctx, id);
    expect(delivered.filter(action => action === 'cloud.connection.first-inventory')).toHaveLength(1);
  });
});

describe('candidate signing-key promotion failure semantics', () => {
  const input = { targetKid: 'next', expectedGeneration: 1, jwksDigest: 'd'.repeat(64) };
  async function connection() {
    const h = harness();
    const created = await h.service.create(ctx, { provider: 'gcp', name: 'Google', projectId: 'customer-project', projectNumber: '123456789012' });
    h.audit.append.mockClear();
    return { ...h, id: created.id };
  }
  it('promotes only a complete verified candidate and preserves deterministic success fact IDs', async () => {
    const h = await connection();
    expect(await h.service.verifySigningKey(ctx, h.id, input)).toMatchObject({ connection: { generation: 2, signingKey: { kid: 'next' } } });
    expect(h.audit.append).toHaveBeenCalledWith(ctx, expect.objectContaining({ providerEventId: `${h.id}:signing-key:2:next` }));
  });
  it('reports an ambiguous committed write honestly and does not emit a false failed-check fact', async () => {
    const h = await connection(), original = h.repo.promoteSigningKey.getMockImplementation()!;
    h.repo.promoteSigningKey.mockImplementation(async (...args) => { await original(...args); throw new Error('Mongo acknowledgement lost'); });
    await expect(h.service.verifySigningKey(ctx, h.id, input)).rejects.toMatchObject({ response: { code: 'signing-key-result-unknown' } });
    expect(h.docs.get(`${ctx.orgId}:${h.id}`)).toMatchObject({ generation: 2, gcp: { signingKey: { kid: 'next' } } });
    expect(h.audit.append).not.toHaveBeenCalled();
  });
  it('uses distinct failed-check event identities for separate attempts and never promotes partial evidence', async () => {
    const h = await connection(); h.factory.verifyGcpSigningKey.mockResolvedValue({ ...empty(), complete: false });
    for (let i = 0; i < 2; i++) await expect(h.service.verifySigningKey(ctx, h.id, input)).rejects.toMatchObject({ response: { code: 'signing-key-verification-failed' } });
    expect(h.repo.promoteSigningKey).not.toHaveBeenCalled();
    const ids = h.audit.append.mock.calls.map(([, e]) => e.providerEventId);
    expect(ids).toHaveLength(2); expect(new Set(ids).size).toBe(2);
    expect(h.docs.get(`${ctx.orgId}:${h.id}`)).toMatchObject({ generation: 1, gcp: { signingKey: { kid: 'old' } } });
  });
  it('rejects stale previews before Google I/O and an acknowledged CAS loss stays a conflict', async () => {
    const h = await connection();
    await expect(h.service.verifySigningKey(ctx, h.id, { ...input, expectedGeneration: 2 })).rejects.toMatchObject({ status: 409 });
    expect(h.factory.verifyGcpSigningKey).not.toHaveBeenCalled();
    h.repo.promoteSigningKey.mockResolvedValue(null);
    await expect(h.service.verifySigningKey(ctx, h.id, input)).rejects.toMatchObject({ status: 409 });
  });
});


describe('fresh read-only cloud VM details', () => {
  const ready = () => { const h = harness(); h.docs.get(`${ctx.orgId}:${id}`)!.status = 'connected'; return h; };
  it('success and provider failure never mutate health, usage or connection cohort timestamps', async () => {
    const h = ready(), before = structuredClone(h.docs.get(`${ctx.orgId}:${id}`));
    expect(await h.service.vm(ctx, id, resource)).toMatchObject({ id: resource, management: { power: 'not-enabled' } });
    h.factory.vm.mockRejectedValueOnce(new Error('sensitive-provider-token'));
    await expect(h.service.vm(ctx, id, resource)).rejects.toMatchObject({ response: { code: 'provider-unavailable' } });
    await h.service.vm(ctx, id, resource); // failure released the shared admission slot
    expect(h.docs.get(`${ctx.orgId}:${id}`)).toEqual(before);
    expect(h.repo.recordResult).not.toHaveBeenCalled(); expect(h.repo.bindLegacySigningKey).not.toHaveBeenCalled(); expect(h.repo.promoteSigningKey).not.toHaveBeenCalled(); expect(h.audit.append).not.toHaveBeenCalled();
  });
  it('requires same org, a verified connection, and an exact provider scope before I/O', async () => {
    const h = ready();
    await expect(h.service.vm({ ...ctx, orgId: 'other' }, id, resource)).rejects.toMatchObject({ status: 404 });
    await expect(h.service.vm(ctx, id, resource.replace('123456789012', '999999999999'))).rejects.toMatchObject({ status: 400 });
    h.docs.get(`${ctx.orgId}:${id}`)!.status = 'pending';
    await expect(h.service.vm(ctx, id, resource)).rejects.toMatchObject({ status: 409 });
    expect(h.factory.vm).not.toHaveBeenCalled();
  });
  it('does not auto-bind a legacy GCP key during this strictly observational read', async () => {
    const h = ready(), doc = h.docs.get(`${ctx.orgId}:${id}`)!;
    doc.provider = 'gcp'; doc.gcp = { projectId: 'customer-project', projectNumber: '123456789012', issuer: 'https://issuer.test', audience: '', subject: '', serviceAccount: '', poolId: '', providerId: '' };
    await expect(h.service.vm(ctx, id, 'projects/123456789012/zones/europe-west1-b/instances/123')).rejects.toMatchObject({ status: 409 });
    expect(h.repo.bindLegacySigningKey).not.toHaveBeenCalled(); expect(h.repo.promoteSigningKey).not.toHaveBeenCalled(); expect(doc.generation).toBe(1); expect(h.factory.vm).not.toHaveBeenCalled();
  });
  it.each(['rotation', 'disconnect'])('discards late detail after %s and releases the shared operation slot', async change => {
    const h = ready(); let release!: (v: CloudVmDetailsV1) => void, entered!: () => void;
    const started = new Promise<void>(r => { entered = r; });
    h.factory.vm.mockImplementationOnce(() => { entered(); return new Promise(r => { release = r; }); });
    const pending = h.service.vm(ctx, id, resource); await started;
    await expect(h.service.inventory(ctx, id)).rejects.toMatchObject({ status: 409 });
    const doc = h.docs.get(`${ctx.orgId}:${id}`)!; doc.generation++; if (change === 'disconnect') doc.status = 'disconnected';
    release(details(h.base)); await expect(pending).rejects.toMatchObject({ status: 409 });
    doc.status = 'connected'; await expect(h.service.vm(ctx, id, resource)).resolves.toMatchObject({ generation: 2 });
    expect(h.repo.recordResult).not.toHaveBeenCalled();
  });
  it.each([['org', 5], ['global', 100]] as const)('includes detail reads in the shared %s concurrency bound', async (scope, limit) => {
    const h = ready(), releases: Array<() => void> = [], pending: Array<Promise<CloudVmDetailsV1>> = [];
    h.factory.vm.mockImplementation((doc, resourceId) => new Promise(resolve => { releases.push(() => resolve(details(doc, resourceId))); }));
    const context = (n: number) => ({ ...ctx, orgId: scope === 'global' ? `org${n}` : ctx.orgId });
    const add = (n: number) => { const c = context(n), key = 'cc' + (n + 1).toString(16).padStart(24, '0'); h.docs.set(`${c.orgId}:${key}`, { ...h.base, _id: key, orgId: c.orgId, status: 'connected' }); return { c, key }; };
    for (let n = 0; n < limit; n++) { const { c, key } = add(n); pending.push(h.service.vm(c, key, resource)); }
    await new Promise<void>(resolve => setImmediate(resolve));
    const next = add(limit); await expect(h.service.vm(next.c, next.key, resource)).rejects.toMatchObject({ status: 409 });
    expect(h.factory.vm).toHaveBeenCalledTimes(limit);
    releases.forEach(release => release()); await Promise.all(pending);
    h.factory.vm.mockImplementation(async (doc, resourceId) => details(doc, resourceId));
    await expect(h.service.vm(next.c, next.key, resource)).resolves.toMatchObject({ id: resource });
  });
});
