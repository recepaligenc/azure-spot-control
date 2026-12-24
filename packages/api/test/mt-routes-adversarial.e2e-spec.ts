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
import { MongoVmsRepo } from '../src/org/repos/vms.repo';
import { UserStore } from '../src/users/user-store.service';
import { OrgStore } from '../src/org/org-store';
import type { OrgContext } from '../src/org/org.service';

/**
 * Adversarial HTTP coverage for the NEW org-scoped routes (rich VM ops, governance, metrics, cost/budget/finance,
 * the SaaS dashboard adapters). The unit tests cover the isolation LOGIC; this proves it at the HTTP boundary (§5.5):
 *  - every route requires auth → 401 without a session;
 *  - a cross-org VM id → 404 (the VM is in another org's physical collection — never reachable);
 *  - a mutating route requires CSRF → 403 without the token;
 *  - the owner (org-admin) can read the no-Azure routes → 200.
 */
const PW = 'Sup3r-Secret-Pw!';
const USERS = { erin: { username: 'mtadv-erin', password: PW }, frank: { username: 'mtadv-frank', password: PW }, gary: { username: 'mtadv-gary', password: PW }, hana: { username: 'mtadv-hana', password: PW } };

describe('Multi-tenant new routes — adversarial HTTP (e2e)', () => {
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
    for (const u of Object.values(USERS)) await seedUser(app, u.username, passwordHash, 'operator');
  }, 60000); // cold ts-jest compile of the full app graph can exceed the default 30s hook timeout

  afterAll(async () => {
    if (mongoOn) await app.get(MongoService).tenantDbForOrgStore().dropDatabase();
    await app?.close();
  });

  const server = () => app.getHttpServer();
  async function login(creds: { username: string; password: string }) {
    const agent = request.agent(server());
    const csrf = (await agent.get('/api/auth/csrf').expect(200)).body.csrfToken as string;
    await agent.post('/api/auth/login').set('x-csrf-token', csrf).send(creds).expect(200);
    return { agent, csrf };
  }
  const ctx = (orgId: string, userId: string): OrgContext => ({ userId, orgId, role: 'org-admin', subtreeIds: [orgId] });
  const vmDoc = (azureId: string, name: string) => ({ _id: 'v' + name, accountId: 'acc', azureId, name, resourceGroup: 'rg', region: 'eastus', size: 'Standard_F8s_v2', priority: 'spot', maxPrice: -1, powerState: 'running', desiredState: 'running', project: null, tagsJson: null, lastSeenAt: new Date() });

  // every new org route requires a session — no auth → 401 (before any org/Azure logic runs)
  // cut-over Phase A twins (/vms → mt/vms): the new read routes (audit/plan mirror-only + locks live-gated) also 401 w/o a session
  const READ_ROUTES = ['/api/mt/vms/vx/disks', '/api/mt/vms/vx/snapshots', '/api/mt/vms/vx/network', '/api/mt/vms/vx/audit', '/api/mt/vms/vx/plan', '/api/mt/vms/vx/locks', '/api/mt/metrics', '/api/mt/cost', '/api/mt/cost/detail', '/api/mt/cost/forecast', '/api/mt/cost/trend', '/api/mt/budget', '/api/mt/budgets', '/api/mt/finance/accounts', '/api/mt/financials', '/api/mt/governance/unmanaged', '/api/mt/governance/unmanaged-report', '/api/mt/activity', '/api/mt/eviction', '/api/mt/notifications', '/api/mt/members', '/api/mt/settings', '/api/mt/billing', '/api/mt/event-sources/prerequisites/acc1', '/api/mt/vms/placement?accountId=acc1&size=Standard_D2s_v5&regions=eastus'];
  it('every new GET route rejects an unauthenticated request with 401', async () => {
    for (const r of READ_ROUTES) await request(server()).get(r).expect(401);
  });

  it('every new mutating route REJECTS an unauthenticated request (401 auth, or 403 CSRF which runs first)', async () => {
    // includes the cut-over Phase A twin mutations (clone/release/project/delete/quota-increase)
    for (const r of ['/api/mt/vms/vx/start', '/api/mt/vms/vx/stop', '/api/mt/vms/vx/clear-override', '/api/mt/vms/vx/clone', '/api/mt/vms/vx/release', '/api/mt/vms/vx/project', '/api/mt/vms/vx/quota-increase', '/api/mt/vms/vx/re-adopt', '/api/mt/governance/adopt']) {
      // a no-session POST carries no valid CSRF token (tokens are session-bound), so it's blocked — 403 (CSRF) or
      // 401 (auth); either way the state change never reaches the handler. Both are correct rejections.
      await request(server()).post(r).send({}).expect((res) => { if (res.status !== 401 && res.status !== 403) throw new Error(`expected 401|403, got ${res.status}`); });
    }
    // the DELETE twin (DELETE /api/mt/vms/:id) — same rejection (no session → 401/CSRF-403 before the handler)
    await request(server()).delete('/api/mt/vms/vx').send({})
      .expect((res) => { if (res.status !== 401 && res.status !== 403) throw new Error(`expected 401|403, got ${res.status}`); });
  });

  it('cross-org: org F cannot reach org E\'s VM through the rich-op routes → 404 (physical collection isolation)', async () => {
    if (!mongoOn) return;
    const e = await login(USERS.erin);
    const orgE = (await e.agent.post('/api/orgs').set('x-csrf-token', e.csrf).send({ name: 'Org E' }).expect(201)).body.orgId as string;
    const f = await login(USERS.frank);
    const orgF = (await f.agent.post('/api/orgs').set('x-csrf-token', f.csrf).send({ name: 'Org F' }).expect(201)).body.orgId as string;
    await vms.syncFromAzure(ctx(orgE, USERS.erin.username), '/sub/x/vm-e', vmDoc('/sub/x/vm-e', 'e-vm'));

    // Org F names org E's REAL mirror row id on EVERY rich-op route (codex 2026-10-21 F4). These checks used to send a
    // made-up id, which would 404 even if the tenant lookup were broken — so they proved nothing. vmDoc stamps
    // `_id: 'v' + name`, so org E's row is `ve-vm`; the guard below proves the id really resolves for its owner.
    const realId = 've-vm';
    const repo = app.get(MongoVmsRepo);
    const ctxE = ctx(orgE, USERS.erin.username);
    const rowBefore = await repo.get(ctxE, realId);
    expect(rowBefore?.azureId).toBe('/sub/x/vm-e');
    const auditBefore = (await e.agent.get(`/api/mt/vms/${realId}/audit`).expect(200)).body as unknown[];

    // the reads (disks/snapshots/network live-gated, audit/plan mirror-only, locks live-gated) — org F's own
    // collection resolves org E's id to NOTHING → 404, never a leak
    for (const sub of ['disks', 'snapshots', 'network', 'audit', 'plan', 'locks']) await f.agent.get(`/api/mt/vms/${realId}/${sub}`).expect(404);
    // the mutations — org F is org-admin of ITS OWN org, so each passes the role gate and CSRF and must 404 on the
    // foreign id; re-adopt (tag drift) resolves the box in the caller's OWN mirror first, so it is a 404, never a claim
    for (const op of ['start', 'stop', 'clear-override', 'release', 're-adopt']) {
      await f.agent.post(`/api/mt/vms/${realId}/${op}`).set('x-csrf-token', f.csrf).send({}).expect(404);
    }
    await f.agent.post(`/api/mt/vms/${realId}/clone`).set('x-csrf-token', f.csrf).send({ name: 'org-f-steal' }).expect(404);
    await f.agent.post(`/api/mt/vms/${realId}/project`).set('x-csrf-token', f.csrf).send({ project: 'x' }).expect(404);
    await f.agent.post(`/api/mt/vms/${realId}/quota-increase`).set('x-csrf-token', f.csrf).send({ newLimit: 20 }).expect(404);
    await f.agent.delete(`/api/mt/vms/${realId}`).set('x-csrf-token', f.csrf).send({}).expect(404);

    // ZERO side effect on org E: its row reads exactly as before, its own timeline gained nothing, no registry claim
    // was taken — and org F's collection did not gain a row from the clone/re-adopt attempts.
    expect(await repo.get(ctxE, realId)).toEqual(rowBefore);
    expect((await e.agent.get(`/api/mt/vms/${realId}/audit`).expect(200)).body).toEqual(auditBefore);
    expect(await app.get(MongoService).registryCollection('vm_claims').findOne({ _id: '/sub/x/vm-e' } as never)).toBeNull();
    expect(await repo.listByAccount(ctx(orgF, USERS.frank.username), 'acc')).toEqual([]);

    // RE-ADOPT with org E's REAL row id while org E's box is QUARANTINED (the state re-adopt acts on). Org F's own
    // collection resolves nothing → 404, and NOTHING about org E's box changes: still quarantined, no registry claim,
    // no adopt/re-adopt audit row. A broken tenant lookup would have reached the adoption path here.
    expect(await repo.markQuarantinedIfUnchanged(ctxE, '/sub/x/vm-e', 'tag-drift', 0)).toBe(true);
    const rowQuarantined = await repo.get(ctxE, 've-vm');
    await f.agent.post('/api/mt/vms/ve-vm/re-adopt').set('x-csrf-token', f.csrf).send({}).expect(404);
    expect(rowQuarantined?.quarantinedAt).toBeTruthy();
    expect(await repo.get(ctxE, 've-vm')).toEqual(rowQuarantined); // the whole row is byte-for-byte unchanged, not just the flag
    expect(await app.get(MongoService).registryCollection('vm_claims').findOne({ _id: '/sub/x/vm-e' } as never)).toBeNull();
    const auditE = (await e.agent.get('/api/mt/vms/ve-vm/audit').expect(200)).body as Array<{ action: string }>;
    expect(auditE.filter((a) => a.action === 're-adopt' || a.action === 'adopt' || a.action === 'adopt-repair')).toEqual([]);

    // TAG-DRIFT RECOVERY (design §14, AC8): the two recovery shapes are still org E's ALONE. Org E's quarantined box carries
    // the instance id recovery acts on (case A) and, in a second pass, is an ON-DEMAND box (case B). Org F naming E's real
    // mirror id, E's mirror id in a different case, or E's resource id gets 404 each time — and nothing moves: the row is
    // byte-identical, no registry document exists, neither organization gained an audit row of ANY kind.
    const mongo = app.get(MongoService);
    const eRows = app.get(OrgStore).for(orgE).collection('vms');
    const auditCount = async () => (await app.get(OrgStore).for(orgE).collection('audit').countDocuments({} as never)) + (await app.get(OrgStore).for(orgF).collection('audit').countDocuments({} as never));
    for (const shape of [{ vmId: 'inst-e', priority: 'spot' }, { vmId: 'inst-e', priority: 'ondemand' }]) {
      await eRows.updateOne({ _id: 've-vm' } as never, { $set: shape } as never);
      const before = await repo.get(ctxE, 've-vm');
      const auditsBefore = await auditCount();
      for (const id of ['ve-vm', 'VE-VM', encodeURIComponent('/sub/x/vm-e')]) {
        await f.agent.post(`/api/mt/vms/${id}/re-adopt`).set('x-csrf-token', f.csrf).send({}).expect(404);
      }
      expect(await repo.get(ctxE, 've-vm')).toEqual(before);
      expect(await mongo.registryCollection('vm_claims').findOne({ _id: '/sub/x/vm-e' } as never)).toBeNull();
      expect(await mongo.registryCollection('vm_claims').findOne({ orgId: { $in: [orgE, orgF] } } as never)).toBeNull(); // no document of any spelling
      expect(await auditCount()).toBe(auditsBefore);
      expect(await repo.listByAccount(ctx(orgF, USERS.frank.username), 'acc')).toEqual([]);
    }
  });

  /**
   * D13-C — the spot placement READ (§5.5 / §2 core 1), 2026-09-22. It takes an account id, a size and a region list
   * from the query string; its shape rules were unit-level only and no test ever sent it a hostile query.
   */
  it('the placement read: every hostile query shape → 400 before any lookup, an unknown account → 400, and it is not taken for a VM id', async () => {
    if (!mongoOn) return;
    const e = await login(USERS.erin);
    await e.agent.post('/api/orgs').set('x-csrf-token', e.csrf).send({ name: 'Org PLC' }).expect(201);
    const base = '/api/mt/vms/placement';
    const good = { accountId: 'acc1', size: 'Standard_D2s_v5', regions: 'eastus' };
    const q = (o: Record<string, string>) => new URLSearchParams(o).toString();
    for (const bad of [
      {},                                                                    // nothing
      { ...good, accountId: '' },                                            // empty id
      { ...good, accountId: 'acc/../x' },                                    // path-ish id
      { ...good, size: 'Standard D2s v5' },                                  // spaces in a size
      { ...good, regions: '' },                                              // no region at all
      { ...good, regions: 'EastUS' },                                        // not an Azure region code
      { ...good, regions: 'eastus, westus' },                                // whitespace in the list
      { ...good, regions: Array.from({ length: 9 }, (_, i) => `r${i}`).join(',') },  // over Azure's limit of eight
      { ...good, regions: 'eastus;drop' },                                   // a separator that is not a comma
    ]) {
      const res = await e.agent.get(`${base}?${q(bad as Record<string, string>)}`).expect(400);
      // REFUSED BY THE SHAPE RULE, not by the account lookup that would also answer 400 — asserting the status alone
      // let a loosened region pattern pass this test (mutation, 2026-09-22), because the unknown account caught it.
      expect(JSON.stringify(res.body.message)).not.toMatch(/no such account/);
    }
    // the SAME key twice arrives as an array, not a string — refused rather than coerced, by the shape rule too
    const twice = await e.agent.get(`${base}?accountId=acc1&size=Standard_D2s_v5&regions=eastus&regions=westus`).expect(400);
    expect(JSON.stringify(twice.body.message)).not.toMatch(/no such account/);
    // a well-formed query naming an account this org does not have: "no such account", never a read elsewhere
    const unknown = await e.agent.get(`${base}?${q(good)}`).expect(400);
    expect(String(unknown.body.message)).toMatch(/no such account/);
    // declared before `:id` — it is never resolved as a VM called "placement"
    expect(String(unknown.body.message)).not.toMatch(/vm not found/);
  });

  /**
   * evt-4c — the Event Grid prerequisite READ (§5.5 / §2 core 1).
   *
   * It is advisory and read-only, but it takes an account id from the caller and resolves it against the ORG, so the
   * cases that matter are the cross-org one and the shape one. A foreign account id must be answered the same way a
   * nonexistent one is — anything else tells org F that org E has an account by that id.
   */
  it('the event-source prerequisite read: bad shape → 400, foreign/unknown account → 400, no leak either way', async () => {
    if (!mongoOn) return;
    const e = await login(USERS.erin);
    await e.agent.post('/api/orgs').set('x-csrf-token', e.csrf).send({ name: 'Org PRQ' }).expect(201);

    // Out-of-grammar ids that REACH the handler are refused before any lookup runs — and that is ASSERTED, not just
    // the status: an unknown account also answers 400, so a status-only check would stay green if the grammar check
    // were removed and the lookup did the refusing (the weakness a mutation exposed in the placement test, 2026-09-22).
    const lookupRefusal = (await e.agent.get('/api/mt/event-sources/prerequisites/acc-does-not-exist').expect(400)).body.message;
    for (const bad of ['a/../b', 'x'.repeat(65), 'a b', '../../etc/passwd', '\u0000null']) {
      const res = await e.agent.get(`/api/mt/event-sources/prerequisites/${encodeURIComponent(bad)}`).expect(400);
      expect(res.body.message).not.toEqual(lookupRefusal);
    }
    // AND the two that do NOT reach it, stated rather than quietly dropped from the list (§1.2). A bare `..` is
    // resolved by the HTTP layer BEFORE routing, so `/prerequisites/..` collapses to the event-sources LIST route
    // and answers 200 with this org's own sources. That is not a traversal and not a leak — it is the caller
    // reading something they are already entitled to — but it is worth pinning, because a future reader seeing
    // "200 on a `..` path" would otherwise have to re-derive whether it mattered.
    for (const collapsing of ['..', '%2e%2e']) {
      const res = await e.agent.get(`/api/mt/event-sources/prerequisites/${collapsing}`);
      expect(res.status).toBe(200);
      expect(Array.isArray(res.body)).toBe(true); // the LIST payload, i.e. this org's own — never another org's
    }
    // A well-formed id that this org does not own is refused — and the refusal is INDISTINGUISHABLE from the one a
    // never-existed id gets, so the response cannot be used to probe another org's account ids.
    const unknown = await e.agent.get('/api/mt/event-sources/prerequisites/acc-does-not-exist').expect(400);
    const foreign = await e.agent.get('/api/mt/event-sources/prerequisites/accBelongingToNobody').expect(400);
    expect(foreign.body.message).toEqual(unknown.body.message);
    // and it never echoes the id back — an error that repeats caller input is how a probe gets confirmation
    expect(JSON.stringify(foreign.body)).not.toContain('accBelongingToNobody');
  });

  it('a mutating route requires CSRF → 403 without the token (cookie-auth state change)', async () => {
    if (!mongoOn) return;
    const e = await login(USERS.erin);
    await e.agent.post('/api/mt/vms/anything/start').send({}).expect(403); // no x-csrf-token → blocked before the handler
  });

  it('wrong-role (same org): an OPERATOR is 403 on money-viewer + org-admin routes — distinct from cross-org 404 (authorization, not cloaking)', async () => {
    if (!mongoOn) return;
    const e = await login(USERS.erin);
    const orgId = (await e.agent.post('/api/orgs').set('x-csrf-token', e.csrf).send({ name: 'Org Role' }).expect(201)).body.orgId as string;
    // add hana to THIS org as an operator (a member, but not a money-viewer / not an org-admin)
    const hanaUser = await app.get(UserStore).findByUsername(USERS.hana.username);
    await app.get(MongoService).registryCollection('memberships').insertOne({ _id: 'm-hana-' + orgId, userId: hanaUser!._id, orgId, role: 'operator', createdAt: new Date() } as never);
    const g = await login(USERS.hana);
    await g.agent.post('/api/orgs/active').set('x-csrf-token', g.csrf).send({ orgId }).expect(200);

    // GET money-viewer routes → 403 for an operator (role gate, the member IS in the org so it's not a 404)
    await g.agent.get('/api/mt/finance/accounts').expect(403);
    await g.agent.get('/api/mt/financials').expect(403);
    await g.agent.get('/api/mt/billing').expect(403); // subscription view = finance/oversight (org-admin/finops/auditor), NOT operator
    // MONEY reads are finance/oversight only — an operator must NOT see org spend / budgets (codex Phase-4 fix)
    await g.agent.get('/api/mt/cost').expect(403);
    await g.agent.get('/api/mt/budget').expect(403);
    await g.agent.get('/api/mt/budgets').expect(403);
    // run-command = ROOT guest execution — org-admin ONLY (valid CSRF, so this is the ROLE gate, not CSRF) (codex Phase-4 HIGH)
    await g.agent.post('/api/mt/vms/anything/run-command').set('x-csrf-token', g.csrf).send({ script: 'echo hi' }).expect(403);
    // org-admin-only governance discovery → 403; the activity feed is oversight-only (org-admin/auditor) → 403
    await g.agent.get('/api/mt/governance/unmanaged').expect(403);
    await g.agent.get('/api/mt/activity').expect(403);
    await g.agent.get('/api/mt/members').expect(403); // member directory = admin surface
    await g.agent.get('/api/mt/settings').expect(403); // settings = admin surface
    // valid CSRF + authenticated WRONG role on a mutating org-admin route → 403 (CSRF passes; the ROLE gate blocks)
    // A2: adopt is ACCOUNT-BOUND now ({accountId, azureId}) — the role gate still fires first for a non-admin.
    await g.agent.post('/api/mt/governance/adopt').set('x-csrf-token', g.csrf).send({ accountId: 'acc', azureId: '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/x' }).expect(403);
    // A2: the unmanaged-report read opens to fleet-visibility roles but NOT to a plain operator → 403
    await g.agent.get('/api/mt/governance/unmanaged-report').expect(403);
    // cut-over Phase A twins — org-admin-ONLY mutations: an operator is 403 (the ROLE gate fires BEFORE any VM
    // resolve, so it's 403 authorization, NOT a 404 cloak — and ZERO Azure/mirror side effect on a rejected mutation).
    await g.agent.post('/api/mt/vms/anything/clone').set('x-csrf-token', g.csrf).send({ name: 'op-clone' }).expect(403);
    await g.agent.post('/api/mt/vms/anything/release').set('x-csrf-token', g.csrf).send({}).expect(403);
    await g.agent.post('/api/mt/vms/anything/quota-increase').set('x-csrf-token', g.csrf).send({ newLimit: 20 }).expect(403);
    await g.agent.delete('/api/mt/vms/anything').set('x-csrf-token', g.csrf).send({}).expect(403);
    // re-adopt writes ownership tags in the customer's Azure — org-admin only; the ROLE gate fires before any resolve
    await g.agent.post('/api/mt/vms/anything/re-adopt').set('x-csrf-token', g.csrf).send({}).expect(403);
    // project is INTENTIONALLY operator-allowed (a cost tag, not intent/power — the task's RBAC), so the operator
    // PASSES the role gate and instead 404s on the nonexistent VM id — proving it is NOT admin-gated (the divergence).
    await g.agent.post('/api/mt/vms/anything/project').set('x-csrf-token', g.csrf).send({ project: 'x' }).expect(404);
  });

  it('the owner (org-admin) of an EMPTY org can read the no-Azure routes → 200 with safe empty data', async () => {
    if (!mongoOn) return;
    const g = await login(USERS.gary); // fresh single-org owner; the org has no VMs → no live retail/Azure calls
    await g.agent.post('/api/orgs').set('x-csrf-token', g.csrf).send({ name: 'Org G' }).expect(201);
    await g.agent.get('/api/mt/metrics').expect(200); // org audit aggregation (empty)
    await g.agent.get('/api/mt/budget').expect(200); // global budget + (empty) cost summary
    await g.agent.get('/api/mt/budgets').expect(200);
    await g.agent.get('/api/mt/eviction').expect(200); // eviction summary (any member)
    await g.agent.get('/api/mt/notifications').expect(200); // notification center (any member)
    expect((await g.agent.get('/api/mt/activity').expect(200)).body).toEqual([]); // org-admin (owner) CAN read the activity feed
    await g.agent.get('/api/mt/settings').expect(200); // org-admin reads settings (defaults when unset)
    expect((await g.agent.get('/api/mt/billing').expect(200)).body).toMatchObject({ planTier: 'free', seatsTotal: 2, renews: null }); // no subscription → honest Free defaults (renews null, not a fake date)
    expect((await g.agent.get('/api/mt/members').expect(200)).body.length).toBeGreaterThanOrEqual(1); // at least the owner's own membership
    expect((await g.agent.get('/api/mt/governance/unmanaged').expect(200)).body).toEqual([]);
    // A2: the report SHAPE contract — an empty org yields the honest empty envelope (both arrays present),
    // never a bare array (the legacy shape) and never a fabricated account row.
    expect((await g.agent.get('/api/mt/governance/unmanaged-report').expect(200)).body).toEqual({ vms: [], accounts: [] });
    expect((await g.agent.get('/api/mt/financials').expect(200)).body).toEqual([]);
    expect((await g.agent.get('/api/mt/finance/accounts').expect(200)).body.accounts).toEqual([]);
  });

  // ── A2 (GAP-CONN): account-bound adopt — validation + cross-org isolation, all with ZERO side effects ────────
  it('adopt VALIDATION: legacy azureId-only payload → 400; malformed accountId → 400; forged non-VM suffix → 400', async () => {
    if (!mongoOn) return;
    const g = await login(USERS.gary);
    await g.agent.post('/api/orgs').set('x-csrf-token', g.csrf).send({ name: 'Org G2' }).expect(201);
    const vmId = '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/x';
    // the pre-A2 payload (no accountId) must now FAIL VALIDATION — silently guessing the account was the defect
    await g.agent.post('/api/mt/governance/adopt').set('x-csrf-token', g.csrf).send({ azureId: vmId }).expect(400);
    await g.agent.post('/api/mt/governance/adopt').set('x-csrf-token', g.csrf).send({ accountId: 'bad id!', azureId: vmId }).expect(400);
    // a non-VM provider suffix must die at the DTO grammar (codex B1 — adopt may only name a virtualMachines id)
    await g.agent.post('/api/mt/governance/adopt').set('x-csrf-token', g.csrf)
      .send({ accountId: 'acc1', azureId: '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Network/publicIPAddresses/steal' }).expect(400);
    // __proto__-shaped extra keys are stripped/rejected by the global pipe — no crash, no pollution (§5.5)
    await g.agent.post('/api/mt/governance/adopt').set('x-csrf-token', g.csrf)
      .send({ accountId: 'acc1', azureId: vmId, __proto__: { polluted: true } }).expect((res) => {
        if (![400, 404].includes(res.status)) throw new Error(`expected 400|404, got ${res.status}`);
      });
  });

  it('adopt CROSS-ORG isolation: an accountId belonging to ANOTHER org → 404 (no existence leak, no side effect)', async () => {
    if (!mongoOn) return;
    // org A registers an account; org B's admin tries to adopt THROUGH it by id
    const a = await login(USERS.hana);
    await a.agent.post('/api/orgs').set('x-csrf-token', a.csrf).send({ name: 'Org A-gov' }).expect(201);
    const created = await a.agent.post('/api/mt/accounts').set('x-csrf-token', a.csrf)
      .send({ name: 'a-acct', subscriptionId: '11111111-1111-1111-1111-111111111111', azureTenantId: '22222222-2222-2222-2222-222222222222', clientId: '33333333-3333-3333-3333-333333333333', clientSecret: 's3cret-value-x', secretExpiresAt: '2030-01-01' });
    if (![200, 201].includes(created.status)) throw new Error(`account create failed: ${created.status}`);
    const foreignAccountId = created.body.id as string;
    const b = await login(USERS.gary);
    await b.agent.post('/api/orgs').set('x-csrf-token', b.csrf).send({ name: 'Org B-gov' }).expect(201);
    const vmId = '/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/x';
    await b.agent.post('/api/mt/governance/adopt').set('x-csrf-token', b.csrf)
      .send({ accountId: foreignAccountId, azureId: vmId }).expect(404); // never leaks the foreign account's existence
  });
});
