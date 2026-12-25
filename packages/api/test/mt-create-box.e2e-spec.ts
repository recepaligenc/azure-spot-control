import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { seedUser } from './seed-user';
import { assertMongoIfRequired } from './mongo-guard';
import { MongoService } from '../src/mongo/mongo.service';
import { AuthService } from '../src/auth/auth.service';
import { MtVmsService } from '../src/org/mt-vms/mt-vms.service';
import { MtVmOpsService } from '../src/org/mt-vms/mt-vmops.service';
import { BoxDeleteExecutor } from '../src/org/mt-vms/box-delete.executor';
import { OwnershipAdminService } from '../src/org/ownership/ownership-admin.service';
import { MtAccountsService } from '../src/org/mt-accounts/mt-accounts.service';
import { MtIdleService } from '../src/org/mt-idle/mt-idle.service';
import { MtDomainsService } from '../src/org/mt-domains/mt-domains.service';
import { BOX_ADDRESS_PORT, type BoxAddressPort } from '../src/org/mt-domains/box-address.port';
import { tenantCollectionName } from '../src/org/org-store';

/**
 * M12 create-box (design/CREATE-BOX-LIVE-DESIGN.md) through the REAL HTTP entry point — with
 * IDLEZERO_ALLOW_LIVE_CREATE OFF (the default), so the whole path runs against the MOCK provisioner:
 * no Azure call, no money, and the mock azureId prefix the wizard badges.
 *
 * AUTHORED per §2; the RUN is owner-gated for this wave (owner instruction 2026-07-05:
 * "bu konuda e2e testleri yapma" — E2E: blocked(owner) in the wave report).
 */
const PW = 'Sup3r-Secret-Pw!';
const ADMIN = { username: 'cb-admin', password: PW };
const ACCOUNT = { name: 'azure-1', subscriptionId: '11111111-2222-3333-4444-555555555555', azureTenantId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', clientId: '99999999-8888-7777-6666-555555555555', clientSecret: 'sek', secretExpiresAt: '2030-01-01T00:00:00.000Z' };
const ED_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIB3BJ2mZ4pYQZ7f8Q2n9X1o5T6u7v8w9x0y1z2A3b4C5 dev@laptop';
const box = (name: string, accountId: string, extra: Record<string, unknown> = {}) => ({
  name, accountId, region: 'eastus', size: 'Standard_D2as_v5', maxPrice: -1,
  sshPublicKey: ED_KEY, osDiskGb: 64, dataDiskGb: 0, publicIp: true, sshSourceCidr: '203.0.113.7/32', ...extra,
});

describe('M12 create box (e2e, mock provisioner — IDLEZERO_ALLOW_LIVE_CREATE off)', () => {
  let app: INestApplication;
  let mongoOn = false;

  beforeAll(async () => {
    delete process.env.IDLEZERO_ALLOW_LIVE_CREATE; // the owner gate stays OFF — this suite must never reach ARM
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    const mongo = app.get(MongoService);
    mongoOn = mongo.isConnected();
    assertMongoIfRequired(mongoOn); // required-but-disconnected ⇒ fail LOUDLY, never silent-skip
    if (mongoOn) { await mongo.tenantDbForOrgStore().dropDatabase(); await mongo.reconcileRegistryIndexes(); }
    const passwordHash = await AuthService.hash(PW);
    await seedUser(app, ADMIN.username, passwordHash, 'operator');
  });
  afterAll(async () => {
    if (mongoOn) await app.get(MongoService).tenantDbForOrgStore().dropDatabase();
    await app?.close();
  });

  const server = () => app.getHttpServer();
  async function login() {
    const agent = request.agent(server());
    const { body } = await agent.get('/api/auth/csrf').expect(200);
    await agent.post('/api/auth/login').set('x-csrf-token', body.csrfToken).send(ADMIN).expect(200);
    return { agent, csrf: body.csrfToken as string };
  }

  it('happy path: the M12 payload creates a MOCK spot box (no Azure), 401 without a session, 400 on bad grammar', async () => {
    if (!mongoOn) return;
    const { agent, csrf } = await login();
    await agent.post('/api/orgs').set('x-csrf-token', csrf).send({ name: 'CB Org' }).expect(201);
    const accountId = (await agent.post('/api/mt/accounts').set('x-csrf-token', csrf).send(ACCOUNT).expect(201)).body.id as string;

    // unauthenticated POST is denied by CSRF (403) BEFORE auth (401) — both refuse; assert no access, no side effect (§5.5)
    await request(server()).post('/api/mt/vms').send(box('cb-noauth', accountId))
      .expect((r) => { if (![401, 403].includes(r.status)) throw new Error('unauth create should be denied, got ' + r.status); });

    // §4.8 grammar failures → 400 with the NAMED problem, no row created
    await agent.post('/api/mt/vms').set('x-csrf-token', csrf).send(box('cb-bad', accountId, { sshPublicKey: 'not-a-key' })).expect(400);
    await agent.post('/api/mt/vms').set('x-csrf-token', csrf).send(box('cb-bad', accountId, { sshSourceCidr: '0.0.0.0/0' })).expect(400);
    await agent.post('/api/mt/vms').set('x-csrf-token', csrf).send(box('cb-bad', accountId, { region: 'moonbase-1' })).expect(400);
    await agent.post('/api/mt/vms').set('x-csrf-token', csrf).send(box('cb-bad', accountId, { size: 'Standard_B1s' })).expect(400); // B-series can't be spot
    await agent.post('/api/mt/vms').set('x-csrf-token', csrf).send(box('cb-bad', accountId, { dataDiskGb: 16 })).expect(400); // 1–31 GiB is not a valid ask

    // a HYPHENATED constrained-vCPU size passes the DTO grammar (owner-hit 400, 2026-07-19): this env's static
    // fallback catalog doesn't list it, so the refusal must be the SERVICE's named "unknown size" — never the
    // DTO's "size must be a valid Azure VM size name" (that would mean the grammar still rejects real names).
    const hy = await agent.post('/api/mt/vms').set('x-csrf-token', csrf).send(box('cb-bad', accountId, { size: 'Standard_E4-2s_v3' })).expect(400);
    expect(JSON.stringify(hy.body)).toContain('unknown size');
    expect(JSON.stringify(hy.body)).not.toContain('must be a valid Azure VM size name');

    // happy path → 201, spot-only, MOCK azureId (flag off — the money gate honored end-to-end)
    const created = await agent.post('/api/mt/vms').set('x-csrf-token', csrf).send(box('cb-one', accountId)).expect(201);
    expect(created.body).toMatchObject({ name: 'cb-one', priority: 'spot', powerState: 'starting', size: 'Standard_D2as_v5' });
    expect(created.body.azureId).toMatch(/^\/subscriptions\/mock\//);

    // W3 (design 2026-07-19): the create persisted the IMMUTABLE assigned-key snapshot — the box surfaces the
    // pasted key's fingerprint with "not-reported" (no agent observation yet), and no raw observed data.
    expect(created.body.sshKeys).toBeDefined();
    expect(created.body.sshKeys.assigned).toHaveLength(1);
    expect(created.body.sshKeys.assigned[0]).toMatchObject({ verdict: 'not-reported' });
    expect(created.body.sshKeys.assigned[0].fingerprint).toMatch(/^SHA256:/);

    // duplicate box name in the org → 409, no second row (codex R2-B2)
    await agent.post('/api/mt/vms').set('x-csrf-token', csrf).send(box('cb-one', accountId)).expect(409);

    const list = await agent.get('/api/mt/vms').expect(200);
    expect(list.body.filter((v: { name: string }) => v.name === 'cb-one')).toHaveLength(1);
    expect(list.body.some((v: { name: string }) => v.name === 'cb-bad' || v.name === 'cb-noauth')).toBe(false); // failed creates left nothing
  });

  it('BEYOND-SPOT C1: on-demand create (mock) + spot/B-series 400 + on-demand/maxPrice 400', async () => {
    if (!mongoOn) return;
    const { agent, csrf } = await login();
    await agent.post('/api/orgs').set('x-csrf-token', csrf).send({ name: 'OD Org' }).expect(201);
    const accountId = (await agent.post('/api/mt/accounts').set('x-csrf-token', csrf).send(ACCOUNT).expect(201)).body.id as string;

    // spot + a B-series (non-spot-capable) size → 400 (named)
    await agent.post('/api/mt/vms').set('x-csrf-token', csrf)
      .send(box('od-badspot', accountId, { size: 'Standard_B2s', priority: 'spot' })).expect(400);
    // on-demand + maxPrice → 400 (spot-only bid ceiling)
    await agent.post('/api/mt/vms').set('x-csrf-token', csrf)
      .send(box('od-badmax', accountId, { size: 'Standard_B2s', priority: 'on-demand', maxPrice: 0.5 })).expect(400);

    // on-demand + a B-series size → 201 MOCK, stored priority on-demand, maxPrice null (not a spot concept)
    const created = await agent.post('/api/mt/vms').set('x-csrf-token', csrf)
      .send(box('od-one', accountId, { size: 'Standard_B2s', priority: 'on-demand', maxPrice: undefined })).expect(201);
    expect(created.body).toMatchObject({ name: 'od-one', priority: 'on-demand', size: 'Standard_B2s' });
    expect(created.body.maxPrice).toBeNull();
    expect(created.body.azureId).toMatch(/^\/subscriptions\/mock\//);

    // codex C1-blocker: with LIVE create ON, an on-demand attempt FAILS CLOSED (regular-VM ARM path not wired) —
    // it must never fall through to createSpotVm. "Live create ON" is BOTH switches since BOX-GATE-01 (2026-10-07):
    // the deployment gate AND the per-run money consent; the on-demand flag is set too, to prove it has no escape yet.
    process.env.IDLEZERO_ALLOW_LIVE_CREATE = '1';
    process.env.ALLOW_LIVE_VM_CREATE = 'true';
    process.env.IDLEZERO_ALLOW_LIVE_ON_DEMAND_CREATE = '1';
    try {
      await agent.post('/api/mt/vms').set('x-csrf-token', csrf)
        .send(box('od-live', accountId, { size: 'Standard_B2s', priority: 'on-demand', maxPrice: undefined })).expect(400);
    } finally {
      delete process.env.IDLEZERO_ALLOW_LIVE_CREATE;
      delete process.env.ALLOW_LIVE_VM_CREATE;
      delete process.env.IDLEZERO_ALLOW_LIVE_ON_DEMAND_CREATE;
    }
  });

  it('UI-P1-003 wave 6: optional environment + workloadType — stored, answered and the workload applied; an unknown value is a 400, no row', async () => {
    if (!mongoOn) return;
    const { agent, csrf } = await login();
    await agent.post('/api/orgs').set('x-csrf-token', csrf).send({ name: 'Env Org' }).expect(201);
    const accountId = (await agent.post('/api/mt/accounts').set('x-csrf-token', csrf).send(ACCOUNT).expect(201)).body.id as string;

    // 400 (standard envelope, the field named) for a value outside the shared lists — nothing is created
    const badEnv = await agent.post('/api/mt/vms').set('x-csrf-token', csrf).send(box('env-bad', accountId, { environment: 'production' })).expect(400);
    expect(JSON.stringify(badEnv.body)).toContain('environment must be one of');
    const badWl = await agent.post('/api/mt/vms').set('x-csrf-token', csrf).send(box('env-bad', accountId, { workloadType: 'dev' })).expect(400);
    expect(JSON.stringify(badWl.body)).toContain('workloadType must be one of');

    // happy WITH the fields: the box answers its environment (on create and on the list)
    const withEnv = await agent.post('/api/mt/vms').set('x-csrf-token', csrf)
      .send(box('env-one', accountId, { environment: 'staging', workloadType: 'interactive' })).expect(201);
    expect(withEnv.body).toMatchObject({ name: 'env-one', environment: 'staging' });
    expect(withEnv.body.workloadNotApplied).toBeUndefined();
    // the named workload type IS the box's M9 workload from birth (the same write as PUT /mt/idle/vms/:id/workload) —
    // interactive, not the serving default
    expect((await agent.get(`/api/mt/idle/vms/${withEnv.body.id}`).expect(200)).body.workload).toBe('interactive');
    const list = await agent.get('/api/mt/vms').expect(200);
    expect(list.body.find((v: { name: string }) => v.name === 'env-one')?.environment).toBe('staging');
    expect(list.body.some((v: { name: string }) => v.name === 'env-bad')).toBe(false);

    // happy WITHOUT them: unchanged — no environment on the box. In an org of its own: a new org's plan admits one box,
    // so a second create in 'Env Org' is a 402 PLAN_LIMIT, not this case.
    const orgB = (await agent.post('/api/orgs').set('x-csrf-token', csrf).send({ name: 'Env Org B' }).expect(201)).body.orgId as string;
    await agent.post('/api/orgs/active').set('x-csrf-token', csrf).send({ orgId: orgB }).expect(200); // creating an org does not switch to it
    const accountB = (await agent.post('/api/mt/accounts').set('x-csrf-token', csrf).send(ACCOUNT).expect(201)).body.id as string;
    const without = await agent.post('/api/mt/vms').set('x-csrf-token', csrf).send(box('env-two', accountB)).expect(201);
    expect(without.body.environment).toBeUndefined();
    expect(without.body.workloadNotApplied).toBeUndefined();
    expect((await agent.get(`/api/mt/idle/vms/${without.body.id}`).expect(200)).body.workload).toBe('serving'); // the M9 default
  });

  it('UI-F-005: the idle choice is the box\'s idle policy from birth (the same write as the Idle auto-sleep card); a bad value is a 400, no row', async () => {
    // composition root: the create reaches the ONE MtIdleService the Idle card's route uses (imported module, never re-provided —
    // the service carries per-instance rate limiters, so a local copy would boot fine and measure nothing)
    expect((app.get(MtVmsService) as unknown as { idle?: unknown }).idle).toBe(app.get(MtIdleService));
    if (!mongoOn) return;
    const { agent, csrf } = await login();
    const orgId = (await agent.post('/api/orgs').set('x-csrf-token', csrf).send({ name: 'Idle Org' }).expect(201)).body.orgId as string;
    await agent.post('/api/orgs/active').set('x-csrf-token', csrf).send({ orgId }).expect(200);
    const accountId = (await agent.post('/api/mt/accounts').set('x-csrf-token', csrf).send(ACCOUNT).expect(201)).body.id as string;

    // 400 (standard envelope, the field named) for a value outside the shared list — the string '30' is not the number 30
    const bad = await agent.post('/api/mt/vms').set('x-csrf-token', csrf).send(box('idle-bad', accountId, { idle: '30' })).expect(400);
    expect(JSON.stringify(bad.body)).toContain('idle must be one of');
    expect((await agent.get('/api/mt/vms').expect(200)).body.some((v: { name: string }) => v.name === 'idle-bad')).toBe(false);

    // happy: an interactive box created with idle 30 sleeps after 30 min idle from birth — a per-box policy, not the org default
    const made = await agent.post('/api/mt/vms').set('x-csrf-token', csrf)
      .send(box('idle-one', accountId, { workloadType: 'interactive', idle: 30 })).expect(201);
    expect(made.body.idleNotApplied).toBeUndefined();
    const st = (await agent.get(`/api/mt/idle/vms/${made.body.id}`).expect(200)).body;
    expect(st.workload).toBe('interactive');
    expect(st.policy).toMatchObject({ source: 'vm', enabled: true, idleThresholdMin: 30 });
  });

  it('UI-F-008: a create naming a verified domain bound to its account maps <name>.<domain> to the new box; a malformed domainId is a 400, no row', async () => {
    // composition root: the @Global MtBoxAddressModule's port resolves in the booted app, the create holds THAT instance, and it
    // reaches the ONE MtDomainsService the Domains routes use (imported, never re-provided)
    const port = app.get<BoxAddressPort>(BOX_ADDRESS_PORT);
    expect((app.get(MtVmsService) as unknown as { boxAddress?: unknown }).boxAddress).toBe(port);
    if (!mongoOn) return;
    const ensure = jest.spyOn(app.get(MtDomainsService), 'ensureBoxAddress');
    const { agent, csrf } = await login();
    const orgId = (await agent.post('/api/orgs').set('x-csrf-token', csrf).send({ name: 'Wake Org' }).expect(201)).body.orgId as string;
    await agent.post('/api/orgs/active').set('x-csrf-token', csrf).send({ orgId }).expect(200);
    const accountId = (await agent.post('/api/mt/accounts').set('x-csrf-token', csrf).send(ACCOUNT).expect(201)).body.id as string;

    // a domain registered through its own route (so its id is the format the service issues), bound to this account, then marked
    // verified in the store: the safe build's resolver never answers a TXT, so a real verify cannot happen here
    const domain = `wake-${Date.now().toString(36)}.dev`; // per run: the global host registry outlives one org
    const dom = (await agent.post('/api/v1/mt/domains').set('x-csrf-token', csrf).send({ domain, accountId }).expect(201)).body as { id: string };
    const domains = app.get(MongoService).tenantDbForOrgStore().collection(tenantCollectionName(orgId, 'domains'));
    await domains.updateOne({ _id: dom.id } as never, { $set: { ownership: 'verified', ownershipEpoch: 1, lastVerifiedAt: new Date().toISOString() } });

    // 400 (standard envelope, the field named) for a domain id that is not one — nothing is created
    const bad = await agent.post('/api/mt/vms').set('x-csrf-token', csrf).send(box('wake-bad', accountId, { address: { domainId: 'not a domain id' } })).expect(400);
    expect(JSON.stringify(bad.body)).toContain('domainId must be a domain id');
    expect((await agent.get('/api/mt/vms').expect(200)).body.some((v: { name: string }) => v.name === 'wake-bad')).toBe(false);

    // happy: the box is created and mapped as <name>.<domain>; the answer carries the host
    const made = await agent.post('/api/mt/vms').set('x-csrf-token', csrf).send(box('wake-one', accountId, { address: { domainId: dom.id } })).expect(201);
    expect(made.body.address).toEqual({ host: `wake-one.${domain}` });
    expect(made.body.addressNotMapped).toBeUndefined();
    expect(ensure).toHaveBeenCalledWith(expect.objectContaining({ orgId }), dom.id, 'wake-one', made.body.azureId);
    // the mapping exists — read back through the Domains list the box page reads (UI-F-009)
    const listed = (await agent.get('/api/v1/mt/domains').expect(200)).body as { id: string; boxes?: { host: string; boxAzureId: string }[] }[];
    expect(listed.find((d) => d.id === dom.id)?.boxes).toEqual([expect.objectContaining({ host: `wake-one.${domain}`, boxAzureId: made.body.azureId })]);
    ensure.mockRestore();
  });

  it('UI-F-011: deleting a box releases its wake address — the same name re-created with the same domain maps again, listed once for the new box', async () => {
    // composition root: both delete paths (the mock-box delete and the journaled live delete) hold the ONE @Global port
    const port = app.get<BoxAddressPort>(BOX_ADDRESS_PORT);
    expect((app.get(MtVmOpsService) as unknown as { boxAddress?: unknown }).boxAddress).toBe(port);
    expect((app.get(BoxDeleteExecutor) as unknown as { boxAddress?: unknown }).boxAddress).toBe(port);
    if (!mongoOn) return;
    const release = jest.spyOn(app.get(MtDomainsService), 'releaseBoxAddresses');
    const { agent, csrf } = await login();
    const orgId = (await agent.post('/api/orgs').set('x-csrf-token', csrf).send({ name: 'Rewake Org' }).expect(201)).body.orgId as string;
    await agent.post('/api/orgs/active').set('x-csrf-token', csrf).send({ orgId }).expect(200);
    const accountId = (await agent.post('/api/mt/accounts').set('x-csrf-token', csrf).send(ACCOUNT).expect(201)).body.id as string;
    // the verified domain, set up exactly as in the UI-F-008 case above
    const domain = `rewake-${Date.now().toString(36)}.dev`;
    const dom = (await agent.post('/api/v1/mt/domains').set('x-csrf-token', csrf).send({ domain, accountId }).expect(201)).body as { id: string };
    const domains = app.get(MongoService).tenantDbForOrgStore().collection(tenantCollectionName(orgId, 'domains'));
    await domains.updateOne({ _id: dom.id } as never, { $set: { ownership: 'verified', ownershipEpoch: 1, lastVerifiedAt: new Date().toISOString() } });

    const first = await agent.post('/api/mt/vms').set('x-csrf-token', csrf).send(box('rewake', accountId, { address: { domainId: dom.id } })).expect(201);
    expect(first.body.address).toEqual({ host: `rewake.${domain}` });

    // delete the (mock) box: 204, and its address is released with the caller's org context
    await agent.delete(`/api/mt/vms/${first.body.id}`).set('x-csrf-token', csrf).send({}).expect(204);
    expect(release).toHaveBeenCalledWith(expect.objectContaining({ orgId }), first.body.azureId);
    await expect(release.mock.results[0].value).resolves.toEqual({ released: [`rewake.${domain}`], failed: [] });

    // the same name, the same domain: mapped again — no host-taken
    const again = await agent.post('/api/mt/vms').set('x-csrf-token', csrf).send(box('rewake', accountId, { address: { domainId: dom.id } })).expect(201);
    expect(again.body.address).toEqual({ host: `rewake.${domain}` });
    expect(again.body.addressNotMapped).toBeUndefined();
    const listed = (await agent.get('/api/v1/mt/domains').expect(200)).body as { id: string; boxes?: { host: string; boxAzureId: string }[] }[];
    expect(listed.find((d) => d.id === dom.id)?.boxes).toEqual([expect.objectContaining({ host: `rewake.${domain}`, boxAzureId: again.body.azureId })]);
    release.mockRestore();
  });

  it('UI-F-012: the paths that stop managing a box hold the ONE @Global wake-address port — release (MtVmOpsService) and abandon (OwnershipAdminService)', () => {
    // composition root: OwnershipModule never imports MtDomainsModule; the booted app hands the abandon the same port instance the
    // create and the deletes hold (the release path is MtVmOpsService, asserted in the UI-F-011 case above)
    const port = app.get<BoxAddressPort>(BOX_ADDRESS_PORT);
    expect(port).toBeDefined();
    expect((app.get(OwnershipAdminService) as unknown as { boxAddress?: unknown }).boxAddress).toBe(port);
    expect((app.get(MtVmOpsService) as unknown as { boxAddress?: unknown }).boxAddress).toBe(port);
  });

  it('UI-F-013: an account removal holds the ONE @Global wake-address port (MtAccountsService)', () => {
    // composition root: MtAccountsModule never imports MtDomainsModule; the booted app hands the account removal the same port
    // instance the create, the deletes and the release paths hold
    const port = app.get<BoxAddressPort>(BOX_ADDRESS_PORT);
    expect(port).toBeDefined();
    expect((app.get(MtAccountsService) as unknown as { boxAddress?: unknown }).boxAddress).toBe(port);
  });
});
