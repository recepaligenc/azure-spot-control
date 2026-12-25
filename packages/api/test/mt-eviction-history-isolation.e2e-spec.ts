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
import { MongoAuditRepo } from '../src/org/repos/audit.repo';
import type { OrgContext } from '../src/org/org.service';
import type { EvictionHistory } from '@idlezero/contracts';

// Route-level cross-org IDOR + happy-path + auth for GET /api/mt/eviction-history — the org-scoped twin of the
// legacy single-tenant GET /eviction-history (BLOCKER-2). The EvictionHistory contract has two parts, both derived
// from the caller org's OWN audit collection + VM mirror (no Azure call): `events` (recent evicted/recovered/
// capacity-blocked audit rows) + `bySku` (per SKU/region eviction + capacity aggregation, kept DISTINCT). So the
// history must never surface another org's events or VMs.
const PW = 'Sup3r-Secret-Pw!';
const USERS = { ivan: { username: 'mteh-ivan', password: PW }, jane: { username: 'mteh-jane', password: PW } };

describe('Multi-tenant eviction-history — route-level cross-org IDOR + happy path (e2e)', () => {
  let app: INestApplication;
  let vms: MtVmsService;
  let audit: MongoAuditRepo;
  let mongoOn = false;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    vms = app.get(MtVmsService);
    audit = app.get(MongoAuditRepo);
    const mongo = app.get(MongoService);
    mongoOn = mongo.isConnected();
    assertMongoIfRequired(mongoOn); // required-but-disconnected ⇒ fail LOUDLY here, never silent-skip to a false-green
    if (mongoOn) {
      await mongo.tenantDbForOrgStore().dropDatabase();
      await mongo.reconcileRegistryIndexes();
    }
    const passwordHash = await AuthService.hash(PW);
    for (const u of Object.values(USERS)) {
      await seedUser(app, u.username, passwordHash, 'operator');
    }
  });

  afterAll(async () => {
    if (mongoOn) await app.get(MongoService).tenantDbForOrgStore().dropDatabase();
    await app?.close();
  });

  const server = () => app.getHttpServer();
  async function login(creds: { username: string; password: string }) {
    const agent = request.agent(server());
    const { body } = await agent.get('/api/auth/csrf').expect(200);
    const csrf = body.csrfToken as string;
    await agent.post('/api/auth/login').set('x-csrf-token', csrf).send(creds).expect(200);
    return { agent, csrf };
  }
  const ctx = (orgId: string, userId: string): OrgContext => ({ userId, orgId, role: 'org-admin', subtreeIds: [orgId] });
  // An evicted spot VM: priority spot + an OPEN evictedAt (Azure preempted it while desired-running).
  const evictedVm = (azureId: string, name: string, over: Record<string, unknown> = {}) => ({
    _id: 'v' + name, accountId: 'acc', azureId, name, resourceGroup: 'rg', region: 'eastus', size: 'Standard_F8s_v2',
    priority: 'spot', maxPrice: -1, powerState: 'deallocated', desiredState: 'running', project: null, tagsJson: null,
    spotStartFailures: 0, lastStartError: null, evictedAt: new Date(), quarantinedAt: null, lastSeenAt: new Date(), ...over,
  });

  it('rejects an unauthenticated read → 401 (no session, no side effect)', async () => {
    await request(server()).get('/api/mt/eviction-history').expect(401);
  });

  it('happy path: the caller org sees its OWN events + bySku; cross-org NEVER leaks org J\'s data', async () => {
    if (!mongoOn) return;
    const i = await login(USERS.ivan);
    const orgI = (await i.agent.post('/api/orgs').set('x-csrf-token', i.csrf).send({ name: 'Org I' }).expect(201)).body.orgId as string;
    const j = await login(USERS.jane);
    const orgJ = (await j.agent.post('/api/orgs').set('x-csrf-token', j.csrf).send({ name: 'Org J' }).expect(201)).body.orgId as string;

    // org I: an evicted VM + a capacity-blocked VM in the SAME SKU/region, plus an audit trail
    await vms.syncFromAzure(ctx(orgI, USERS.ivan.username), '/sub/i/vm-i1', evictedVm('/sub/i/vm-i1', 'i-evicted'));
    await vms.syncFromAzure(ctx(orgI, USERS.ivan.username), '/sub/i/vm-i2', evictedVm('/sub/i/vm-i2', 'i-capacity', {
      evictedAt: null, lastStartError: 'capacity', spotStartFailures: 5,
    }));
    await audit.append(ctx(orgI, USERS.ivan.username), { actorUserId: 'system', action: 'evicted', vmAzureId: '/sub/i/vm-i1', detail: 'spot capacity reclaimed' });
    await audit.append(ctx(orgI, USERS.ivan.username), { actorUserId: 'system', action: 'recovered', vmAzureId: '/sub/i/vm-i1' });
    await audit.append(ctx(orgI, USERS.ivan.username), { actorUserId: 'ivan', action: 'start', vmAzureId: '/sub/i/vm-i1' }); // NOT an eviction action → excluded

    // org J: a DIFFERENT evicted VM + its own audit trail
    await vms.syncFromAzure(ctx(orgJ, USERS.jane.username), '/sub/j/vm-j1', evictedVm('/sub/j/vm-j1', 'j-evicted', { region: 'westus' }));
    await audit.append(ctx(orgJ, USERS.jane.username), { actorUserId: 'system', action: 'evicted', vmAzureId: '/sub/j/vm-j1', detail: 'j reclaimed' });

    // org I reads its OWN history
    const iHist = (await i.agent.get('/api/mt/eviction-history').expect(200)).body as EvictionHistory;
    // events: only the eviction/recovery actions, never the 'start' row, and never org J's event
    const iActions = iHist.events.map((e) => e.action).sort();
    expect(iActions).toEqual(['evicted', 'recovered']);
    expect(iHist.events.some((e) => e.detail === 'j reclaimed')).toBe(false); // cross-org event isolation
    expect(iHist.events.some((e) => e.vmId === '/sub/j/vm-j1')).toBe(false);
    // bySku: eviction (1) + capacityBlocked (1) DISTINCT in the eastus F8s row; never org J's westus row
    const iEast = iHist.bySku.find((r) => r.sku === 'Standard_F8s_v2' && r.region === 'eastus')!;
    expect(iEast).toMatchObject({ evictions: 1, capacityBlocked: 1 });
    expect(iHist.bySku.some((r) => r.region === 'westus')).toBe(false); // cross-org VM isolation
    expect(iEast.maxPrice).toBe(-1); // both VMs agree on -1

    // org J reads its OWN history — a single evicted event/row, and NEVER org I's data
    const jHist = (await j.agent.get('/api/mt/eviction-history').expect(200)).body as EvictionHistory;
    expect(jHist.events.map((e) => e.action)).toEqual(['evicted']);
    expect(jHist.events.some((e) => e.detail === 'spot capacity reclaimed')).toBe(false);
    expect(jHist.bySku).toEqual([{ sku: 'Standard_F8s_v2', region: 'westus', evictions: 1, capacityBlocked: 0, maxPrice: -1 }]);
    expect(jHist.bySku.some((r) => r.region === 'eastus')).toBe(false);
  });

  it('an org with no spot trouble → an empty history (no events, no bySku)', async () => {
    if (!mongoOn) return;
    // Jane logs in fresh, creates a brand-new org with no VMs/audit, and switches to it as the active org.
    const j = await login(USERS.jane);
    const orgClean = (await j.agent.post('/api/orgs').set('x-csrf-token', j.csrf).send({ name: 'Org Clean' }).expect(201)).body.orgId as string;
    await j.agent.post('/api/orgs/active').set('x-csrf-token', j.csrf).send({ orgId: orgClean }).expect(200);
    const hist = (await j.agent.get('/api/mt/eviction-history').expect(200)).body as EvictionHistory;
    expect(hist).toEqual({ events: [], bySku: [] });
  });
  it('normal mixed-case Azure VM audit includes its canonical durable stop revision without leaking another tenant', async () => {
    if (!mongoOn) throw new Error('Real isolated Mongo is required for canonical audit regression');
    const i = await login(USERS.ivan), j = await login(USERS.jane);
    const orgI = (await i.agent.post('/api/orgs').set('x-csrf-token', i.csrf).send({ name: 'Audit case I' }).expect(201)).body.orgId as string;
    const orgJ = (await j.agent.post('/api/orgs').set('x-csrf-token', j.csrf).send({ name: 'Audit case J' }).expect(201)).body.orgId as string;
    const arm = '/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/Case-RG/providers/Microsoft.Compute/virtualMachines/Case-VM';
    await vms.syncFromAzure(ctx(orgI, USERS.ivan.username), arm, evictedVm(arm, 'case-owned'));
    await vms.syncFromAzure(ctx(orgJ, USERS.jane.username), arm, evictedVm(arm, 'case-foreign'));
    await audit.append(ctx(orgI, USERS.ivan.username), { actorUserId: 'system', action: 'started', vmAzureId: arm, detail: 'original mixed-case legacy history' });
    const mongo = app.get(MongoService);
    await mongo.withTransaction(async session => {
      await audit.appendStopRevision(ctx(orgI, USERS.ivan.username), { factId: 'a'.repeat(64), groupId: 'b'.repeat(64), digest: 'c'.repeat(64),
        resourceId: arm.toLowerCase(), classification: 'unexplained', state: 'provisional', retired: false, occurredAt: new Date(), receivedAt: new Date() }, session);
      await audit.appendStopRevision(ctx(orgJ, USERS.jane.username), { factId: 'd'.repeat(64), groupId: 'e'.repeat(64), digest: 'f'.repeat(64),
        resourceId: arm.toLowerCase(), classification: 'unexplained', state: 'provisional', retired: false, occurredAt: new Date(), receivedAt: new Date() }, session);
    });
    const list = (await i.agent.get('/api/mt/vms').expect(200)).body as Array<{ id: string; name: string }>;
    const owned = list.find(v => v.name === 'case-owned')!; expect(owned).toBeDefined();
    const history = (await i.agent.get(`/api/mt/vms/${owned.id}/audit`).expect(200)).body as Array<{ action: string; detail: string; stopCause?: { status: string; revisionId: string } }>;
    expect(history.some(r => r.detail === 'original mixed-case legacy history')).toBe(true);
    const durable = history.filter(r => r.stopCause?.status === 'durable');
    expect(durable).toHaveLength(1); expect(durable[0].stopCause!.revisionId).toBe('a'.repeat(64));
    expect(history.some(r => r.stopCause?.revisionId === 'd'.repeat(64))).toBe(false);
    await j.agent.get(`/api/mt/vms/${owned.id}/audit`).expect(404);
    // Non-Azure resource IDs retain their case-sensitive identity; no provider-agnostic case fold.
    await audit.append(ctx(orgI, USERS.ivan.username), { actorUserId: 'system', action: 'stop-cause-corrected', vmAzureId: 'arn:aws:ec2:region:account:instance/case-sensitive' });
    expect(await audit.listByVmAzureId(ctx(orgI, USERS.ivan.username), 'arn:aws:ec2:region:account:instance/CASE-SENSITIVE')).toHaveLength(0);
  });

});
