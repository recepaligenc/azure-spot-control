/**
 * §2 core 1 / §5.5 — the NEGATIVE tests of the new mutating routes (design/MULTI-TENANT-DESIGN.md §13.13 AC11) and of
 * re-adopt with the ownership operations: no auth → 401 · no CSRF → 403 · wrong role → 403 · another organization's id →
 * 404 · malformed id → 400 — each asserting that NO side effect ran (the registry document, the audit logs, Azure).
 * Routes: POST /api/mt/ownership/:azureId/abandon (org-admin) · POST /api/platform/ownership/:azureId/override (platform
 * role only) · POST /api/mt/vms/:id/re-adopt · POST /api/mt/vms/:id/release.
 */
import request from 'supertest';
import {
  Booted, Actor, SUB, adminOfNewOrg, armId, auditRows, boot, claimDoc, login, memberOf, seedBox, seedUsers, shutdown,
} from './ownership-ops-harness';
import { NAMES } from './connection-names';

const enc = (id: string) => encodeURIComponent(id);
let seq = 0;
const fresh = (p: string) => `${p}${++seq}x${Date.now().toString(36)}`;

describe('ownership admin routes — adversarial HTTP (e2e)', () => {
  let b: Booted;
  let E: Actor; // org E: an org-admin with an UNFINISHED operation
  let F: Actor; // org F: an org-admin of ANOTHER organization
  let operator: Actor; // a member of E with the operator role
  let platform: { agent: ReturnType<typeof request.agent>; csrf: string };
  const claims = () => b.mongo.registryCollection('vm_claims');

  /** An unfinished adopt of org E, stale and ended — the state abandon acts on. */
  async function unfinished(name: string): Promise<string> {
    b.azure.addVm(name);
    const id = armId(name).toLowerCase();
    const t = new Date(Date.now() - 20 * 60_000);
    await claims().insertOne({
      _id: id, orgId: E.orgId, accountId: E.accountId, state: 'op', gen: 3, nonce: 'none', claimedAt: t, receipts: [],
      azure: { resourceId: id, subscriptionId: SUB, resourceGroup: 'rg', name },
      op: { id: `op-${name}`, request: 'adopt', kind: 'adopt', attempt: 'none', step: 2, phase: 'admitted', startedAt: t, renewedAt: t, maxAgeAt: new Date(t.getTime() + 1_800_000), actor: 'user:x', target: {}, prior: { state: 'absent' }, writes: [] },
    } as never);
    return armId(name);
  }
  /** Everything a refused request must leave untouched. */
  async function snapshot(azureId: string) {
    return {
      doc: await claimDoc(b, azureId),
      auditE: await auditRows(b, E.orgId), auditF: await auditRows(b, F.orgId),
      tags: JSON.stringify([...b.azure.vms.values()].map((v) => [v.id, v.tags])),
      sends: JSON.stringify(b.azure.sends),
    };
  }

  beforeAll(async () => {
    b = await boot();
    await seedUsers(b.app, ['ownadv-e', 'ownadv-f', 'ownadv-op']);
    await seedUsers(b.app, ['ownadv-platform'], 'admin');
    E = await adminOfNewOrg(b.app, 'ownadv-e', 'Ownership Adv E');
    F = await adminOfNewOrg(b.app, 'ownadv-f', 'Ownership Adv F');
    operator = await memberOf(b.app, E, 'ownadv-op', 'operator');
    platform = await login(b.app, 'ownadv-platform');
  }, 180_000);
  afterAll(async () => { await shutdown(b); });

  describe('POST /api/mt/ownership/:azureId/abandon', () => {
    it('no session → 401 (a valid anonymous CSRF token, so the AUTH guard is what refuses), no side effect', async () => {
      const id = await unfinished(fresh('adv1-'));
      const before = await snapshot(id);
      const anon = request.agent(b.app.getHttpServer());
      const csrf = (await anon.get('/api/auth/csrf').expect(200)).body.csrfToken as string;
      await anon.post(`/api/mt/ownership/${enc(id)}/abandon`).set('x-csrf-token', csrf).send({}).expect(401);
      expect(await snapshot(id)).toEqual(before);
    });

    it('authenticated but WITHOUT a CSRF token → 403, no side effect', async () => {
      const id = await unfinished(fresh('adv2-'));
      const before = await snapshot(id);
      await E.agent.post(`/api/mt/ownership/${enc(id)}/abandon`).send({}).expect(403);
      expect(await snapshot(id)).toEqual(before);
    });

    it('wrong role: an OPERATOR member of the organization → 403, the operation is untouched', async () => {
      const id = await unfinished(fresh('adv3-'));
      const before = await snapshot(id);
      await operator.agent.post(`/api/mt/ownership/${enc(id)}/abandon`).set('x-csrf-token', operator.csrf).send({}).expect(403);
      expect(await snapshot(id)).toEqual(before);
    });

    it('another organization\'s REAL id → 404 (indistinguishable from absent), E\'s document, audit logs and Azure byte-for-byte unchanged', async () => {
      const id = await unfinished(fresh('adv4-'));
      const before = await snapshot(id);
      await F.agent.post(`/api/mt/ownership/${enc(id)}/abandon`).set('x-csrf-token', F.csrf).send({}).expect(404);
      expect(await snapshot(id)).toEqual(before);
    });

    it.each([
      ['not an id at all', 'not-an-azure-id'],
      ['a forged non-VM provider suffix', '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Network/publicIPAddresses/steal-me'],
      ['a path with a traversal', '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/../../x'],
      ['an oversized id', `/subscriptions/s/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/${'a'.repeat(500)}`],
    ])('malformed id (%s) → 400 before anything is read, no side effect', async (_label, bad) => {
      const id = await unfinished(fresh('adv5-'));
      const before = await snapshot(id);
      await E.agent.post(`/api/mt/ownership/${enc(bad)}/abandon`).set('x-csrf-token', E.csrf).send({}).expect(400);
      expect(await snapshot(id)).toEqual(before);
    });

    it('a VM with NO unfinished operation of this organization → 404 and nothing written', async () => {
      const id = armId(fresh('adv6-'));
      await E.agent.post(`/api/mt/ownership/${enc(id)}/abandon`).set('x-csrf-token', E.csrf).send({}).expect(404);
      expect(await claimDoc(b, id)).toBeNull();
    });

    it('the org-admin of the operation\'s own organization CAN abandon it: 200 with the settled state, one audit row naming the actor, the registry back to its prior shape', async () => {
      const id = await unfinished(fresh('adv7-'));
      const res = await E.agent.post(`/api/mt/ownership/${enc(id)}/abandon`).set('x-csrf-token', E.csrf).send({}).expect(200);
      expect(res.body).toMatchObject({ settledTo: 'prior-shape' });
      expect(await claimDoc(b, id)).toBeNull();
      const facts = await auditRows(b, E.orgId, { action: 'ownership-abandon' });
      expect(facts.at(-1)).toMatchObject({ actorUserId: `user:${E.userId}` });
    });
  });

  describe('POST /api/platform/ownership/:azureId/override (PLATFORM role only)', () => {
    it('no session → 401, no side effect', async () => {
      const id = await unfinished(fresh('ovr1-'));
      const before = await snapshot(id);
      const anon = request.agent(b.app.getHttpServer());
      const csrf = (await anon.get('/api/auth/csrf').expect(200)).body.csrfToken as string;
      await anon.post(`/api/platform/ownership/${enc(id)}/override`).set('x-csrf-token', csrf).send({}).expect(401);
      expect(await snapshot(id)).toEqual(before);
    });

    it('platform operator WITHOUT a CSRF token → 403, no side effect', async () => {
      const id = await unfinished(fresh('ovr2-'));
      const before = await snapshot(id);
      await platform.agent.post(`/api/platform/ownership/${enc(id)}/override`).send({}).expect(403);
      expect(await snapshot(id)).toEqual(before);
    });

    it('wrong role: an ORG-ADMIN is not a platform operator → 403, and so is an operator member — the operation is untouched', async () => {
      const id = await unfinished(fresh('ovr3-'));
      const before = await snapshot(id);
      await E.agent.post(`/api/platform/ownership/${enc(id)}/override`).set('x-csrf-token', E.csrf).send({}).expect(403);
      await operator.agent.post(`/api/platform/ownership/${enc(id)}/override`).set('x-csrf-token', operator.csrf).send({}).expect(403);
      expect(await snapshot(id)).toEqual(before);
    });

    it.each([
      ['not an id at all', 'not-an-azure-id'],
      ['a forged non-VM provider suffix', '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Network/publicIPAddresses/x'],
    ])('malformed id (%s) → 400, no side effect', async (_l, bad) => {
      const id = await unfinished(fresh('ovr4-'));
      const before = await snapshot(id);
      await platform.agent.post(`/api/platform/ownership/${enc(bad)}/override`).set('x-csrf-token', platform.csrf).send({}).expect(400);
      expect(await snapshot(id)).toEqual(before);
    });

    it('an id nobody holds → 404; an operation with NO unresolved write → 404 (nothing to resolve); both write nothing', async () => {
      await platform.agent.post(`/api/platform/ownership/${enc(armId(fresh('ovr5-')))}/override`).set('x-csrf-token', platform.csrf).send({}).expect(404);
      const id = await unfinished(fresh('ovr5b-'));
      const before = await snapshot(id);
      await platform.agent.post(`/api/platform/ownership/${enc(id)}/override`).set('x-csrf-token', platform.csrf).send({}).expect(404);
      expect(await snapshot(id)).toEqual(before);
    });

    it('with an unresolved write but a HEALTHY account the override is refused (409): the write resolves by itself after its quiet window', async () => {
      const name = fresh('ovr6-');
      const id = await unfinished(name);
      await claims().updateOne({ _id: id.toLowerCase() } as never, { $set: { 'op.writes': [{ seq: 0, kind: 'vm-tags-merge', resourceId: id.toLowerCase(), intent: {}, state: 'unknown', issueBy: new Date(Date.now() - 3_600_000) }] } });
      const before = await snapshot(id);
      await platform.agent.post(`/api/platform/ownership/${enc(id)}/override`).set('x-csrf-token', platform.csrf).send({}).expect(409);
      expect(await snapshot(id)).toEqual(before);
    });

    it('with the account DELETED the platform operator resolves the write: 200, the entry is `unknown-abandoned` with the account state as evidence, an audit row names the operator in the OWNING organization\'s log only', async () => {
      const G = await adminOfNewOrg(b.app, 'ownadv-f', 'Ownership Adv G-deleted-account');
      const name = fresh('ovr7-');
      b.azure.addVm(name);
      const id = armId(name).toLowerCase();
      const t = new Date(Date.now() - 20 * 60_000);
      await claims().insertOne({
        _id: id, orgId: G.orgId, accountId: G.accountId, state: 'op', gen: 3, nonce: 'none', claimedAt: t, receipts: [],
        azure: { resourceId: id, subscriptionId: SUB, resourceGroup: 'rg', name },
        op: { id: `op-${name}`, request: 'adopt', kind: 'adopt', attempt: 'none', step: 2, phase: 'admitted', startedAt: t, renewedAt: t, maxAgeAt: new Date(t.getTime() + 1_800_000), actor: 'user:x', target: {}, prior: { state: 'absent' },
          writes: [{ seq: 0, kind: 'vm-tags-merge', resourceId: id, intent: {}, state: 'unknown', issueBy: t }] },
      } as never);
      await b.store.for(G.orgId).collection('accounts').deleteOne({ _id: G.accountId } as never);
      const auditEBefore = (await auditRows(b, E.orgId)).length;
      const res = await platform.agent.post(`/api/platform/ownership/${enc(armId(name))}/override`).set('x-csrf-token', platform.csrf).send({}).expect(200);
      expect(res.body).toMatchObject({ operationId: `op-${name}`, abandonedWrites: 1 });
      expect((await claimDoc(b, id))!.op.writes[0]).toMatchObject({ state: 'unknown-abandoned', evidence: { account: 'deleted' } });
      const facts = await auditRows(b, G.orgId, { action: 'ownership-override' });
      expect(facts).toHaveLength(1);
      expect(facts[0].actorUserId).toMatch(/^platform:/);
      expect((await auditRows(b, E.orgId)).length).toBe(auditEBefore); // no other organization's log gained a row
    });

    // L12b / L12c (state-machine test list): the override resolves EVERY unresolved ledger state, not only `unknown`.
    // `issuing` = the intent was recorded and the send may or may not have gone out; `accepted` = Azure took the write and
    // the attempt died before it settled. Both block a takeover (design §13.4), so both must be resolvable (§13.6.7).
    describe.each(['issuing', 'accepted'] as const)('an `%s` ledger entry (§13.6.7 override)', (state) => {
      it('with a HEALTHY account the override is refused (409) and nothing changes — the entry is not resolved for a live account', async () => {
        const name = fresh(`ovr-h-${state}-`);
        const id = await unfinished(name);
        await claims().updateOne({ _id: id.toLowerCase() } as never, { $set: { 'op.writes': [{ seq: 0, kind: 'vm-tags-merge', resourceId: id.toLowerCase(), intent: {}, state, issueBy: new Date(Date.now() - 3_600_000), issuedAt: new Date(Date.now() - 3_600_000) }] } });
        const before = await snapshot(id);
        await platform.agent.post(`/api/platform/ownership/${enc(id)}/override`).set('x-csrf-token', platform.csrf).send({}).expect(409);
        expect(await snapshot(id)).toEqual(before);
        expect((await claimDoc(b, id))!.op.writes[0].state).toBe(state);
      });

      it('with the account DELETED the entry resolves to `unknown-abandoned` (resolvedAt + the account state as evidence) and the operation becomes abandonable by the org-admin', async () => {
        const G = await adminOfNewOrg(b.app, 'ownadv-f', `Ownership Adv G-${state}`);
        const name = fresh(`ovr-d-${state}-`);
        b.azure.addVm(name);
        const id = armId(name).toLowerCase();
        const t = new Date(Date.now() - 20 * 60_000);
        // a RELEASE operation: with the account gone, abandon finishes it locally (the table row "unreadable → released-azure-not-changed")
        await claims().insertOne({
          _id: id, orgId: G.orgId, accountId: G.accountId, state: 'op', gen: 3, nonce: 'none', claimedAt: t, receipts: [],
          azure: { resourceId: id, subscriptionId: SUB, resourceGroup: 'rg', name },
          op: { id: `op-${name}`, request: 'release', attempt: 'none', step: 2, phase: 'tag-issued', startedAt: t, renewedAt: t, maxAgeAt: new Date(t.getTime() + 1_800_000), actor: 'user:x', target: {}, prior: { state: 'confirmed', nonce: 'n0', claimedAt: t },
            writes: [{ seq: 0, kind: 'vm-tags-delete', resourceId: id, intent: { keys: ['managedBy'] }, state, issueBy: t, issuedAt: t }] },
        } as never);
        // before the override the unresolved write blocks the org-admin's abandon (409), and nothing changes
        await G.agent.post(`/api/mt/ownership/${enc(armId(name))}/abandon`).set('x-csrf-token', G.csrf).send({}).expect(409);
        expect((await claimDoc(b, id))!.op.writes[0].state).toBe(state);
        await b.store.for(G.orgId).collection('accounts').deleteOne({ _id: G.accountId } as never);
        const res = await platform.agent.post(`/api/platform/ownership/${enc(armId(name))}/override`).set('x-csrf-token', platform.csrf).send({}).expect(200);
        expect(res.body).toMatchObject({ operationId: `op-${name}`, abandonedWrites: 1 });
        const resolved = (await claimDoc(b, id))!.op.writes[0];
        expect(resolved).toMatchObject({ state: 'unknown-abandoned', evidence: { account: 'deleted' } });
        expect(resolved.resolvedAt).toBeInstanceOf(Date);
        const facts = await auditRows(b, G.orgId, { action: 'ownership-override' });
        expect(facts).toHaveLength(1);
        expect(facts[0].actorUserId).toMatch(/^platform:/);
        // now the org-admin can abandon it
        const out = await G.agent.post(`/api/mt/ownership/${enc(armId(name))}/abandon`).set('x-csrf-token', G.csrf).send({}).expect(200);
        expect(out.body).toMatchObject({ operationId: `op-${name}`, settledTo: 'released-azure-not-changed' });
      });
    });
  });

  describe('re-adopt and release with the ownership operations — cross-organization and role negatives', () => {
    it('re-adopt of ANOTHER organization\'s real, quarantined box id → 404, no registry document created, no audit row, E\'s row byte-for-byte unchanged', async () => {
      const name = fresh('rdp1-');
      b.azure.addVm(name);
      const box = await seedBox(b, E, name);
      await b.store.for(E.orgId).collection('vms').updateOne({ _id: box._id } as never, { $set: { quarantinedAt: new Date(), quarantineReason: 'tag-drift', quarantineVersion: 1 } } as never);
      const rowBefore = await b.store.for(E.orgId).collection('vms').findOne({ _id: box._id } as never);
      const auditF = (await auditRows(b, F.orgId)).length;
      await F.agent.post(`/api/mt/vms/${box._id}/re-adopt`).set('x-csrf-token', F.csrf).send({}).expect(404);
      expect(await claimDoc(b, box.azureId)).toBeNull();
      expect(await b.store.for(E.orgId).collection('vms').findOne({ _id: box._id } as never)).toEqual(rowBefore);
      expect((await auditRows(b, F.orgId)).length).toBe(auditF);
      expect(b.azure.sends.claim).toBe(0);
    });

    it('re-adopt by an OPERATOR member → 403 and nothing is written', async () => {
      const name = fresh('rdp2-');
      b.azure.addVm(name);
      const box = await seedBox(b, E, name);
      await b.store.for(E.orgId).collection('vms').updateOne({ _id: box._id } as never, { $set: { quarantinedAt: new Date(), quarantineReason: 'tag-drift', quarantineVersion: 1 } } as never);
      await operator.agent.post(`/api/mt/vms/${box._id}/re-adopt`).set('x-csrf-token', operator.csrf).send({}).expect(403);
      expect(await claimDoc(b, box.azureId)).toBeNull();
    });

    it('re-adopt where two organizations record the machine → 409 with the ONE generic body for the caller, no organization named, no write', async () => {
      const name = fresh('rdp3-');
      b.azure.addVm(name);
      const box = await seedBox(b, E, name);
      await b.store.for(E.orgId).collection('vms').updateOne({ _id: box._id } as never, { $set: { quarantinedAt: new Date(), quarantineReason: 'tag-drift', quarantineVersion: 1 } } as never);
      await seedBox(b, F, name);
      const res = await E.agent.post(`/api/mt/vms/${box._id}/re-adopt`).set('x-csrf-token', E.csrf).send({}).expect(409);
      expect(res.body).toMatchObject({ code: 'ownership-ambiguous', message: 'the app cannot decide who owns this machine — contact support' });
      expect(JSON.stringify(res.body)).not.toMatch(new RegExp(`${F.orgId}|${F.username}|Ownership Adv F`));
      expect(await claimDoc(b, box.azureId)).toBeNull();
      expect(b.azure.sends.claim).toBe(0);
    });

    it('release: a cross-organization box id → 404 with no registry write; a malformed operationId → 400; an operator → 403', async () => {
      const name = fresh('rel1-');
      b.azure.addVm(name, { tags: { managedBy: NAMES.managedValue, [NAMES.owner]: E.nonce } });
      const box = await seedBox(b, E, name);
      await F.agent.post(`/api/mt/vms/${box._id}/release`).set('x-csrf-token', F.csrf).send({}).expect(404);
      await E.agent.post(`/api/mt/vms/${box._id}/release`).set('x-csrf-token', E.csrf).send({ operationId: 'not an id; drop table' }).expect(400);
      await operator.agent.post(`/api/mt/vms/${box._id}/release`).set('x-csrf-token', operator.csrf).send({}).expect(403);
      expect(await claimDoc(b, box.azureId)).toBeNull();
      expect(b.azure.sends.remove).toBe(0);
    });

    it('release by the org-admin answers with the OPERATION ID and the outcome (the additive contract field)', async () => {
      const name = fresh('rel2-');
      b.azure.addVm(name, { tags: { managedBy: NAMES.managedValue, [NAMES.owner]: E.nonce } });
      const box = await seedBox(b, E, name);
      const res = await E.agent.post(`/api/mt/vms/${box._id}/release`).set('x-csrf-token', E.csrf).send({}).expect(200);
      expect(res.body).toMatchObject({ outcome: 'released', operationId: expect.stringMatching(/^[0-9A-HJKMNP-TV-Z]{26}$/) });
      expect((await claimDoc(b, box.azureId))!.receipts[0].opId).toBe(res.body.operationId);
    });
  });
});
