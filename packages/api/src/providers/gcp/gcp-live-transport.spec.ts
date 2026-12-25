import { GcpLiveTransport } from './gcp-live-transport';
import { GcpWorkloadAssertion } from './gcp-workload-assertion.port';
import type { CloudConnectionDoc } from '../../org/mt-cloud-connections/cloud-connections.repo';

const fixture = (): CloudConnectionDoc => ({ _id: 'cc' + '2'.repeat(24), orgId: 'org1', provider: 'gcp', name: 'test', scopeId: 'customer-project', regions: [], generation: 1,
  status: 'pending', createdAt: new Date(), verifiedAt: null, firstInventoryAt: null, errorCode: null,
  gcp: { projectId: 'customer-project', projectNumber: '123456789012', serviceAccount: 'spot-inv-0123456789abcdef@customer-project.iam.gserviceaccount.com', poolId: 'spot-0123456789abcdef', providerId: 'inventory',
    issuer: 'https://gateway.test/oidc/cloud', subject: 'org1:cc' + '2'.repeat(24), audience: 'https://iam.googleapis.com/projects/123456789012/locations/global/workloadIdentityPools/spot-0123456789abcdef/providers/inventory' } });
describe('Google Cloud live token and inventory protocol (local fetch seam)', () => {
  let calls: Array<{ url: URL; init: RequestInit }>, pages: unknown[], project: Record<string, unknown>, mint: jest.Mock;
  const original = global.fetch;
  beforeEach(() => {
    calls = []; pages = [{ items: {} }]; project = { projectId: 'customer-project', name: 'projects/123456789012', state: 'ACTIVE' }; mint = jest.fn(async () => 'test-workload-assertion');
    global.fetch = jest.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input)); calls.push({ url, init });
      let body: unknown;
      if (url.href === 'https://sts.googleapis.com/v1/token') body = { access_token: 'test-sts-token', token_type: 'Bearer', expires_in: 900 };
      else if (url.hostname === 'iamcredentials.googleapis.com') body = { accessToken: 'test-sa-token', expireTime: new Date(Date.now() + 900_000).toISOString() };
      else if (url.hostname === 'cloudresourcemanager.googleapis.com') body = project;
      else if (url.hostname === 'compute.googleapis.com') body = pages.shift();
      else throw new Error('Unexpected external endpoint');
      return new Response(JSON.stringify(body), { status: 200 });
    }) as typeof fetch;
  });
  afterEach(() => { global.fetch = original; });
  const transport = () => new GcpLiveTransport({ mint: (...args: unknown[]) => mint(...args) } as unknown as GcpWorkloadAssertion);
  it('uses STS → exact service account → exact project → fixed paginated Compute endpoint', async () => {
    pages = [{ items: { 'zones/europe-west1-b': { instances: [{ id: '123', name: 'vm-one', status: 'RUNNING', scheduling: { provisioningModel: 'SPOT' } }] } }, nextPageToken: 'page+2?&' }, { items: {} }];
    const result = await transport().inventory(fixture());
    expect(calls.map(c => c.url.hostname)).toEqual(['sts.googleapis.com', 'iamcredentials.googleapis.com', 'cloudresourcemanager.googleapis.com', 'compute.googleapis.com', 'compute.googleapis.com']);
    expect(JSON.parse(calls[0].init.body as string)).toMatchObject({ subjectToken: 'test-workload-assertion', audience: fixture().gcp!.audience.replace('https:', '') });
    expect(decodeURIComponent(calls[1].url.pathname)).toContain(fixture().gcp!.serviceAccount + ':generateAccessToken');
    expect(new Headers(calls[1].init.headers).get('authorization')).toBe('Bearer test-sts-token');
    expect(new Headers(calls[3].init.headers).get('authorization')).toBe('Bearer test-sa-token');
    expect(calls[4].url.searchParams.get('pageToken')).toBe('page+2?&');
    expect(calls.every(c => c.init.redirect === 'error' && c.init.signal instanceof AbortSignal)).toBe(true);
    expect(result).toMatchObject({ complete: true, resources: [{ id: 'projects/123456789012/zones/europe-west1-b/instances/123', spot: true }], errors: [] });
    expect(JSON.stringify(result)).not.toMatch(/test-sts-token|test-sa-token|test-workload-assertion/);
  });
  it('a successful empty inventory is complete and does not invent resources', async () => {
    expect(await transport().inventory(fixture())).toMatchObject({ complete: true, resources: [], errors: [] });
  });
  it.each(['scope', 'audience', 'service-account'])('rejects a substituted %s binding before token mint/exchange', async target => {
    const doc = fixture();
    if (target === 'scope') doc.scopeId = 'other-project';
    if (target === 'audience') doc.gcp!.audience += '-changed';
    if (target === 'service-account') doc.gcp!.serviceAccount = 'inventory@other-project.iam.gserviceaccount.com';
    await expect(transport().inventory(doc)).rejects.toThrow(/binding/); expect(mint).not.toHaveBeenCalled(); expect(calls).toHaveLength(0);
  });
  it('rechecks both numeric project identity and active state before Compute', async () => {
    project.name = 'projects/987654321012';
    await expect(transport().inventory(fixture())).rejects.toMatchObject({ response: { code: 'project-mismatch' } });
    expect(calls).toHaveLength(3);
  });
  it('marks scope warnings/unreachable zones partial and stops a repeated token', async () => {
    pages = [{ items: { 'zones/europe-west1-b': { warning: { code: 'MISSING_PERMISSION' } } }, unreachables: ['zones/us-east1-b'] }];
    expect(await transport().inventory(fixture())).toMatchObject({ complete: false, resources: [], errors: [{ scope: 'zones/us-east1-b', code: 'inventory-unavailable' }, { scope: 'zones/europe-west1-b', code: 'partial-inventory' }] });
    pages = [{ nextPageToken: 'repeat' }, { nextPageToken: 'repeat' }];
    await expect(transport().inventory(fixture())).rejects.toThrow('Invalid Google Cloud page token');
  });
  it('provider error bodies cannot leak access tokens through API-facing exceptions', async () => {
    global.fetch = jest.fn(async () => new Response('sensitive-provider-body-and-token', { status: 403 })) as typeof fetch;
    await expect(transport().inventory(fixture())).rejects.toMatchObject({ response: { code: 'permission-denied' } });
    try { await transport().inventory(fixture()); } catch (error) { expect(String(error)).not.toContain('sensitive-provider-body-and-token'); }
  });
  it.each([-1, 3_600_000])('rejects service-account expiry offset %s before resource calls', async offset => {
    const regular = global.fetch;
    global.fetch = jest.fn(async (input, init) => String(input).startsWith('https://iamcredentials.googleapis.com/')
      ? new Response(JSON.stringify({ accessToken: 'sensitive-token', expireTime: new Date(Date.now() + offset).toISOString() }))
      : regular(input, init)) as typeof fetch;
    await expect(transport().inventory(fixture())).rejects.toThrow('invalid credential lifetime');
    expect(calls.some(call => call.url.hostname === 'compute.googleapis.com')).toBe(false);
  });
  it.each([
    ['nonarray unreachables', { unreachables: 'zones/europe-west1-b' }],
    ['null items', { items: null }],
    ['null scoped item', { items: { 'zones/europe-west1-b': null } }],
    ['nonobject scoped item', { items: { 'zones/europe-west1-b': [] } }],
    ['null instances', { items: { 'zones/europe-west1-b': { instances: null } } }],
    ['nonarray instances', { items: { 'zones/europe-west1-b': { instances: {} } } }],
    ['false page token', { nextPageToken: false }],
    ['zero page token', { nextPageToken: 0 }],
    ['unsafe numeric ID', { items: { 'zones/europe-west1-b': { instances: [{ id: Number('18446744073709551610'), name: 'vm' }] } } }],
    ['duplicate identity', { items: { 'zones/europe-west1-b': { instances: [{ id: '123', name: 'vm' }, { id: '123', name: 'vm-copy' }] } } }],
  ])('rejects malformed inventory as incomplete evidence: %s', async (_case, body) => {
    pages = [body];
    await expect(transport().inventory(fixture())).rejects.toMatchObject({ status: 503 });
  });
  it('enforces the resource bound inside a single provider page', async () => {
    pages = [{ items: { 'zones/europe-west1-b': { instances: Array.from({ length: 10_001 }, (_, i) => ({ id: String(i + 1), name: 'vm-' + i })) } } }];
    await expect(transport().inventory(fixture())).rejects.toMatchObject({ status: 503 });
  });

  it('reads fresh details by exact uint64 native identity on a later page using only pinned mint and list permission', async () => {
    const nativeId = '18446744073709551610', id = `projects/123456789012/zones/europe-west1-b/instances/${nativeId}`;
    pages = [{ items: {}, nextPageToken: 'later' }, { items: { 'zones/europe-west1-b': { instances: [{ id: nativeId, name: 'vm-one', status: 'RUNNING',
      machineType: 'https://www.googleapis.com/compute/v1/projects/customer-project/zones/europe-west1-b/machineTypes/e2-medium',
      scheduling: { provisioningModel: 'SPOT' }, disks: [{ boot: true, type: 'PERSISTENT' }], metadata: { items: [{ key: 'startup-script', value: 'sensitive-script' }] }, networkInterfaces: [{ networkIP: '10.0.0.1' }] }] } } }];
    const doc = fixture();
    const result = await transport().vm(doc, id);
    expect(result).toMatchObject({ id, machineType: 'e2-medium', provisioning: 'spot', rootStorage: 'persistent', localStorage: 'absent', management: { power: 'not-enabled', eligibility: 'not-assessed' } });
    expect(mint).toHaveBeenCalledWith(doc, undefined);
    expect(calls.filter(c => c.url.hostname === 'compute.googleapis.com').every(c => c.url.pathname.endsWith('/aggregated/instances'))).toBe(true);
    expect(JSON.stringify(result)).not.toMatch(/sensitive-script|10\.0\.0\.1|test-sa-token/);
  });
  it('same name recreated with a different immutable ID is absent, and a partial absence is not 404', async () => {
    pages = [{ items: { 'zones/europe-west1-b': { instances: [{ id: '124', name: 'same-name' }] } } }];
    await expect(transport().vm(fixture(), 'projects/123456789012/zones/europe-west1-b/instances/123')).rejects.toMatchObject({ status: 404 });
    pages = [{ items: {}, unreachables: ['zones/europe-west1-b'] }];
    await expect(transport().vm(fixture(), 'projects/123456789012/zones/europe-west1-b/instances/123')).rejects.toMatchObject({ status: 503 });
  });
  it.each(['projects/999999999999/zones/europe-west1-b/instances/123', 'projects/123456789012/zones/europe-west1-b/instances/vm-name',
    'projects/123456789012/zones/europe-west1-b/instances/18446744073709551616', 'https://attacker.test/123'])('rejects foreign/name/non-uint64 detail identity before mint: %s', async id => {
    await expect(transport().vm(fixture(), id)).rejects.toMatchObject({ status: 400 }); expect(mint).not.toHaveBeenCalled(); expect(calls).toHaveLength(0);
  });
  it('bounds UTF-8 response bytes before JSON parsing and rejects raw provider URLs', async () => {
    const regular = global.fetch;
    global.fetch = jest.fn(async (input, init) => String(input).startsWith('https://compute.googleapis.com/') ? new Response('x'.repeat(5_000_001)) : regular(input, init)) as typeof fetch;
    await expect(transport().inventory(fixture())).rejects.toThrow('response is too large');
  });

  it.each([{ type: ['PERSISTENT'] }, { type: ['SCRATCH'] }, { type: { value: 'PERSISTENT' } }, { type: null }])('treats malformed JSON disk type %j as unknown through the actual wire parser', async ({ type }) => {
    pages = [{ items: { 'zones/europe-west1-b': { instances: [{ id: '123', name: 'vm-one', disks: [{ boot: true, type }] }] } } }];
    const result = await transport().vm(fixture(), 'projects/123456789012/zones/europe-west1-b/instances/123');
    expect(result).toMatchObject({ rootStorage: 'unknown', localStorage: 'unknown', management: { power: 'not-enabled', eligibility: 'not-assessed' } });
  });

});
