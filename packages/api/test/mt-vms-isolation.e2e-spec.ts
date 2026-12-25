import { MongoAccountsRepo } from '../src/org/repos/accounts.repo';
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

// Route-level cross-org IDOR for the multi-tenant VM mirror. The mirror is populated via the worker's per-org
// write path (syncFromAzure); the read API must show only the caller org's VMs.
// Route assertions retain their original deadline; indexed fixture setup has its own hook budget.
jest.setTimeout(30000);
const PW = 'Sup3r-Secret-Pw!';
const USERS = { carol: { username: 'mtvm-carol', password: PW }, dave: { username: 'mtvm-dave', password: PW } };

describe('Multi-tenant VM mirror — route-level cross-org IDOR (e2e)', () => {
  let app: INestApplication;
  let vms: MtVmsService;
  let mongoOn = false;
  let c: Awaited<ReturnType<typeof login>>, d: Awaited<ReturnType<typeof login>>, orgC: string, orgD: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    vms = app.get(MtVmsService);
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

  // Cold tenant provisioning is a precondition, separate from the route-isolation deadlines.
  beforeEach(async () => {
    if (!mongoOn) return;
    c = await login(USERS.carol);
    orgC = (await c.agent.post('/api/orgs').set('x-csrf-token', c.csrf).send({ name: 'Org C' }).expect(201)).body.orgId as string;
    d = await login(USERS.dave);
    orgD = (await d.agent.post('/api/orgs').set('x-csrf-token', d.csrf).send({ name: 'Org D' }).expect(201)).body.orgId as string;
  }, 120000);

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
  const vmDoc = (azureId: string, name: string) => ({ _id: 'v' + name, accountId: 'acc', azureId, name, resourceGroup: 'rg', region: 'eastus', size: 'Standard_F8s_v2', priority: 'spot', maxPrice: -1, powerState: 'running', desiredState: 'running', project: null, tagsJson: null, lastSeenAt: new Date() });

  it('org C cannot see org D\'s VMs through the read API (route-level isolation)', async () => {
    if (!mongoOn) return;

    // the worker mirrors a VM into each org (per-org write path)
    await vms.syncFromAzure(ctx(orgC, USERS.carol.username), '/sub/x/vm-c', vmDoc('/sub/x/vm-c', 'c-vm'));
    await vms.syncFromAzure(ctx(orgD, USERS.dave.username), '/sub/x/vm-d', vmDoc('/sub/x/vm-d', 'd-vm'));

    // each org sees only its own VM through the API
    expect((await c.agent.get('/api/mt/vms').expect(200)).body.map((v: { name: string }) => v.name)).toEqual(['c-vm']);
    expect((await d.agent.get('/api/mt/vms').expect(200)).body.map((v: { name: string }) => v.name)).toEqual(['d-vm']);
    // org D cannot fetch org C's VM by id → 404 (different physical collection)
    await d.agent.get('/api/mt/vms/vc-vm').expect(404);
    await c.agent.get('/api/mt/vms/vc-vm').expect(200);
  });

  // ---- Wave 2 (saas-backend-wiring): GET /mt/vms/:id/schedule (scheduleView over the mirrored tags + tz) ----
  it('GET /mt/vms/:id/schedule returns the window + tz from the mirrored tags, cross-org-safe', async () => {
    if (!mongoOn) return;
    // the worker mirrored the schedule TAGS onto the VmDoc; the GET reads scheduleView over them (TAG keys = literals)
    const scheduled = { ...vmDoc('/sub/x/vm-sched', 'sched'), tagsJson: { scheduleEnabled: 'true', openUk: '08:00', closeUk: '20:00', days: '1,2,3,4,5' } };
    await vms.syncFromAzure(ctx(orgC, USERS.carol.username), '/sub/x/vm-sched', scheduled);
    const res = await c.agent.get('/api/mt/vms/vsched/schedule').expect(200);
    expect(res.body).toMatchObject({ enabled: true, openUk: '08:00', closeUk: '20:00', tz: 'Europe/London' });
    expect(res.body.days).toEqual([1, 2, 3, 4, 5]); // ISO weekdays (1=Mon..7=Sun) — the canonical backend encoding
    // cross-org isolation: org D cannot read org C's VM schedule → 404 (different physical collection)
    await d.agent.get('/api/mt/vms/vsched/schedule').expect(404);
  });

  // ---- Cut-over Phase A twins: GET /mt/vms/:id/audit + /plan (mirror-only reads, physically org-scoped) ----
  it('GET /mt/vms/:id/plan returns the reconcile dry-run from the mirror; cross-org-safe (twin of /vms/:id/plan)', async () => {
    if (!mongoOn) return;
    // a manual-override 'run' intent tag flips the TRUE effective intent to running (over the stale desiredState scalar)
    const overridden = { ...vmDoc('/sub/x/vm-plan', 'plan'), powerState: 'deallocated', desiredState: 'stopped', tagsJson: { manualOverride: 'run' } };
    await vms.syncFromAzure(ctx(orgC, USERS.carol.username), '/sub/x/vm-plan', overridden);
    // With NO account behind the box the worker never reaches it — it walks accounts, then their boxes — so the dry-run
    // says HELD, not "will start" (domain pass DA4). This test used to expect willAct:true on exactly that state.
    const orphan = await c.agent.get('/api/mt/vms/vplan/plan').expect(200);
    expect(orphan.body).toMatchObject({ desired: 'running', action: 'start', willAct: false });
    expect(orphan.body.reason).toMatch(/no longer in this organization/);
    // Give the box its account, with power control ON, and the worker WOULD start it.
    await app.get(MongoAccountsRepo).create(ctx(orgC, USERS.carol.username), {
      _id: 'acc', name: 'c', subscriptionId: 'x', azureTenantId: 't', source: 'sp-secret', spClientId: 'c', spSecretEnc: 'enc', isDefault: true,
      capabilityIntent: { power: true },
    } as never, 1);
    const res = await c.agent.get('/api/mt/vms/vplan/plan').expect(200);
    expect(res.body).toMatchObject({ desired: 'running', action: 'start', willAct: true }); // effectiveDesired(tags) wins
    expect(res.body.reason).toContain('manual override: run');
    // cross-org isolation: org D cannot read org C's VM plan → 404 (different physical collection)
    await d.agent.get('/api/mt/vms/vplan/plan').expect(404);
  });

  it('GET /mt/vms/:id/audit returns THIS VM\'s recent activity from the org log; cross-org-safe (twin of /vms/:id/audit)', async () => {
    if (!mongoOn) return;
    const azureId = '/sub/x/vm-audit';
    await vms.syncFromAzure(ctx(orgC, USERS.carol.username), azureId, vmDoc(azureId, 'aud'));
    // seed an audit row for THIS VM directly through the org audit repo (the same write path the worker/ops use)
    const auditRepo = app.get(MongoAuditRepo);
    await auditRepo.append(ctx(orgC, USERS.carol.username), { actorUserId: USERS.carol.username, action: 'start', detail: 'manual run', vmAzureId: azureId });
    const res = await c.agent.get('/api/mt/vms/vaud/audit').expect(200);
    expect(Array.isArray(res.body)).toBe(true);
    expect(res.body[0]).toMatchObject({ action: 'start', detail: 'manual run', actorUserId: USERS.carol.username });
    // cross-org isolation: org D cannot read org C's VM audit slice → 404 (different physical collection)
    await d.agent.get('/api/mt/vms/vaud/audit').expect(404);
  });
});
