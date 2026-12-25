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
import type { OrgContext } from '../src/org/org.service';
import type { Alert } from '@idlezero/contracts';

// Route-level cross-org IDOR + happy-path for the org-scoped proactive alert banner (GET /api/mt/alerts). Alerts
// are DERIVED live from the caller org's OWN VM mirror + reconcile-liveness + budget — so the banner must never
// surface another org's VMs, and a capacity-blocked VM in the caller's own org must produce a capacity alert.
const PW = 'Sup3r-Secret-Pw!';
const USERS = { gina: { username: 'mtal-gina', password: PW }, hugo: { username: 'mtal-hugo', password: PW } };

describe('Multi-tenant alerts banner — route-level cross-org IDOR + happy path (e2e)', () => {
  let app: INestApplication;
  let vms: MtVmsService;
  let mongoOn = false;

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
  // A capacity-blocked spot VM: priority spot + lastStartError capacity + failures AT the shared threshold (5) so the
  // SAME spot-block verdict the VM cards use reads it as capacity-blocked.
  const capacityBlockedVm = (azureId: string, name: string) => ({
    _id: 'v' + name, accountId: 'acc', azureId, name, resourceGroup: 'rg', region: 'eastus', size: 'Standard_F8s_v2',
    priority: 'spot', maxPrice: -1, powerState: 'deallocated', desiredState: 'running', project: null, tagsJson: null,
    spotStartFailures: 5, lastStartError: 'capacity', evictedAt: null, quarantinedAt: null, lastSeenAt: new Date(),
  });

  it('rejects an unauthenticated read → 401 (no session, no side effect)', async () => {
    await request(server()).get('/api/mt/alerts').expect(401);
  });

  it('happy path: a capacity-blocked VM in the caller org → a capacity alert; cross-org never leaks org B\'s VMs', async () => {
    if (!mongoOn) return;
    const g = await login(USERS.gina);
    const orgG = (await g.agent.post('/api/orgs').set('x-csrf-token', g.csrf).send({ name: 'Org G' }).expect(201)).body.orgId as string;
    const h = await login(USERS.hugo);
    const orgH = (await h.agent.post('/api/orgs').set('x-csrf-token', h.csrf).send({ name: 'Org H' }).expect(201)).body.orgId as string;

    // org G mirrors a capacity-blocked VM; org H mirrors a healthy VM
    await vms.syncFromAzure(ctx(orgG, USERS.gina.username), '/sub/x/vm-g', capacityBlockedVm('/sub/x/vm-g', 'g-vm'));
    await vms.syncFromAzure(ctx(orgH, USERS.hugo.username), '/sub/x/vm-h', {
      ...capacityBlockedVm('/sub/x/vm-h', 'h-vm'), spotStartFailures: 0, lastStartError: null, powerState: 'running',
    });

    // org G sees its OWN capacity alert, naming its OWN VM
    const gAlerts = (await g.agent.get('/api/mt/alerts').expect(200)).body as { alerts: Alert[]; asOf: string; notCovered: string[] };
    const gCapacity = gAlerts.alerts.filter((a) => a.category === 'capacity');
    expect(gCapacity).toHaveLength(1);
    expect(gCapacity[0].vmName).toBe('g-vm');
    // cross-org isolation: org G's alerts NEVER reference org H's VM (different physical collection)
    expect(gAlerts.alerts.some((a) => a.vmName === 'h-vm')).toBe(false);
    expect(gAlerts.notCovered.length).toBeGreaterThan(0);

    // org H (healthy VM) has NO capacity alert, and never sees org G's VM
    const hAlerts = (await h.agent.get('/api/mt/alerts').expect(200)).body as { alerts: Alert[] };
    expect(hAlerts.alerts.some((a) => a.category === 'capacity')).toBe(false);
    expect(hAlerts.alerts.some((a) => a.vmName === 'g-vm')).toBe(false);
  });
});
