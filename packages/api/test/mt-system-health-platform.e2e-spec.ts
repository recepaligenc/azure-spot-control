import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { seedUser } from './seed-user';
import { assertMongoIfRequired } from './mongo-guard';
import { MongoService } from '../src/mongo/mongo.service';
import { AuthService } from '../src/auth/auth.service';
import { MongoVmsRepo } from '../src/org/repos/vms.repo';
import { OrgStore } from '../src/org/org-store';
import type { OrgContext } from '../src/org/org.service';
import type { SystemHealth } from '@idlezero/contracts';

/**
 * The PLATFORM SystemHealth twin (`GET /api/mt/health/system`, L4 BLOCKER-3). Two invariants under test:
 *
 *  (1) RBAC — it is a CROSS-ORG oversight surface, so it is gated to the platform `admin` role (§5.2). An
 *      unauthenticated caller → 401; an authenticated NON-admin platform role (operator) → 403 with NO data leak.
 *
 *  (2) Platform aggregation — the snapshot's fleet counts span EVERY non-suspended org, not one tenant's slice. Two
 *      different operators each create an org and mirror a VM; the platform admin (a member of NEITHER org) reads
 *      the twin and sees BOTH orgs' VMs summed into managedVms — the whole control-plane fleet, the capability the
 *      legacy `/health/system` provided.
 */
const PW = 'Sup3r-Secret-Pw!';
const USERS = {
  root: { username: 'mtsh-root', password: PW, role: 'admin' }, // platform admin — the oversight role
  op: { username: 'mtsh-op', password: PW, role: 'operator' }, // non-admin platform role → 403
  alice: { username: 'mtsh-alice', password: PW, role: 'operator' }, // owns org A
  bob: { username: 'mtsh-bob', password: PW, role: 'operator' }, // owns org B
};

describe('Multi-tenant SystemHealth twin — platform RBAC + cross-org aggregation (e2e)', () => {
  let app: INestApplication;
  let vmsRepo: MongoVmsRepo;
  let mongoOn = false;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    // Seed the mirror through a repo built on the shared OrgStore (OrgModule exports it) — deliberately NOT via
    // MtVmsService, so this platform-health e2e stays independent of the in-flight mt-vms twin's compile state.
    vmsRepo = new MongoVmsRepo(app.get(OrgStore));
    const mongo = app.get(MongoService);
    mongoOn = mongo.isConnected();
    assertMongoIfRequired(mongoOn); // required-but-disconnected ⇒ fail LOUDLY here, never silent-skip to a false-green
    if (mongoOn) {
      await mongo.tenantDbForOrgStore().dropDatabase();
      await mongo.reconcileRegistryIndexes();
    }
    const passwordHash = await AuthService.hash(PW);
    for (const u of Object.values(USERS)) {
      await seedUser(app, u.username, passwordHash, u.role);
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
    // Send ONLY {username, password} — the login DTO whitelist rejects extra fields (the USERS entries also carry
    // a `role`, which is a SEED concern, never part of the login body).
    await agent.post('/api/auth/login').set('x-csrf-token', csrf).send({ username: creds.username, password: creds.password }).expect(200);
    return { agent, csrf };
  }
  const ctx = (orgId: string, userId: string): OrgContext => ({ userId, orgId, role: 'org-admin', subtreeIds: [orgId] });
  const vmDoc = (azureId: string, name: string, over: Record<string, unknown> = {}) => ({
    _id: 'v' + name, accountId: 'acc', azureId, name, resourceGroup: 'rg', region: 'eastus', size: 'Standard_F8s_v2',
    priority: 'spot', maxPrice: -1, powerState: 'running', desiredState: 'running', project: null, tagsJson: null,
    spotStartFailures: 0, lastStartError: null, evictedAt: null, quarantinedAt: null, lastSeenAt: new Date(), ...over,
  });

  it('rejects an unauthenticated read → 401 (no session, no leak)', async () => {
    await request(server()).get('/api/mt/health/system').expect(401);
  });

  it('rejects a NON-admin platform role → 403 (RBAC: cross-org oversight is admin-only, no data leak)', async () => {
    if (!mongoOn) return;
    const o = await login(USERS.op);
    const res = await o.agent.get('/api/mt/health/system').expect(403);
    // the 403 body must not carry any fleet snapshot (no reconcile/fleet leak on the forbidden path)
    expect(res.body).not.toHaveProperty('fleet');
    expect(res.body).not.toHaveProperty('reconcile');
  });

  it('platform admin: the snapshot aggregates the fleet ACROSS orgs it is not a member of + DISTINCT metrics', async () => {
    if (!mongoOn) return;
    // two different operators each create an org and mirror a VM (a capacity-blocked one in A, a healthy one in B)
    const a = await login(USERS.alice);
    const orgA = (await a.agent.post('/api/orgs').set('x-csrf-token', a.csrf).send({ name: 'Org A' }).expect(201)).body.orgId as string;
    const b = await login(USERS.bob);
    const orgB = (await b.agent.post('/api/orgs').set('x-csrf-token', b.csrf).send({ name: 'Org B' }).expect(201)).body.orgId as string;

    await vmsRepo.upsertByAzureId(
      ctx(orgA, USERS.alice.username), '/sub/x/vm-a',
      vmDoc('/sub/x/vm-a', 'a-vm', { spotStartFailures: 5, lastStartError: 'capacity', powerState: 'deallocated' }),
    );
    await vmsRepo.upsertByAzureId(ctx(orgB, USERS.bob.username), '/sub/x/vm-b', vmDoc('/sub/x/vm-b', 'b-vm'));

    // the platform admin is a member of NEITHER org, yet sees the whole control-plane fleet
    const root = await login(USERS.root);
    const res = await root.agent.get('/api/mt/health/system').expect(200);
    const health = res.body as SystemHealth;

    // reconcile heartbeat present (the progressing/stuck signal, §3.7)
    expect(health.reconcile).toHaveProperty('stale');
    expect(typeof health.reconcile.stale).toBe('boolean');
    expect(health.reconcile).toHaveProperty('runsLastHour');
    expect(health.reconcile).toHaveProperty('expectedRunsPerHour');

    // fleet aggregates BOTH orgs (2 VMs), with eviction/capacity/quota kept DISTINCT
    expect(health.fleet.managedVms).toBe(2); // org A + org B — the cross-org platform view
    expect(health.fleet.running).toBe(1); // only org B's VM is running
    expect(health.fleet.capacityBlocked).toBe(1); // org A's at-threshold capacity VM
    expect(health.fleet.quotaBlocked).toBe(0);
    expect(health.fleet.evictions24h).toBe(0);
  });
});
