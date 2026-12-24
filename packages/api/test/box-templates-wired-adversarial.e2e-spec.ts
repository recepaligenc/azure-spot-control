import request from 'supertest';
import { MtVmsService } from '../src/org/mt-vms/mt-vms.service';
import { MtVmOpsService } from '../src/org/mt-vms/mt-vmops.service';
import { KeptDisksService } from '../src/org/mt-vms/kept-disks.service';
import { MtReconcileService } from '../src/org/mt-reconcile/mt-reconcile.service';
import { BoxTemplatesService } from '../src/org/mt-box-templates/box-templates.service';
import { CreateAttemptsService } from '../src/org/mt-box-templates/create-attempts.service';
import { CreateJourneyService } from '../src/org/mt-box-templates/create-journey.service';
import { KeptDiskHoldsRepo } from '../src/org/mt-box-templates/kept-disk-holds.repo';
import { KeptDiskReservation } from '../src/org/mt-box-templates/kept-disk-reservation.service';
import { adminOfNewOrg, count, memberOf, seedUsers, shutdown, type Actor } from './box-templates-harness';
import { addAccount, bootWired, diskArm, keptDiskInv, liveOff, liveOn, uuid, vmArm, type Wired } from './box-templates-wired-harness';

/**
 * REQ-BOX-TEMPLATE T4 — NEGATIVE SECURITY on every route the wiring changed (global §5.5, §2 core 1): no auth → 401/403, the
 * wrong role → 403, another tenant's id → 404, a malicious payload → 400 — each asserting that NO SIDE EFFECT ran (no box row,
 * no template change, no hold, no tombstone, no audit row, nothing sent to Azure). Plus the composition root: the consumers resolve
 * the SAME journal instances (a local re-registration would boot fine and measure nothing).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Doc = Record<string, any>;

describe('box templates — negative security on the changed routes (e2e, real Mongo)', () => {
  let b: Wired;
  let ada: Actor; // org-admin of org A
  let ola: Actor; // an in-org OPERATOR of org A (not an admin)
  let cyd: Actor; // org-admin of ANOTHER org B
  let accA: { id: string; nonce: string };
  let accB: { id: string; nonce: string };

  beforeAll(async () => {
    b = await bootWired();
    if (!b.mongoOn) return;
    await seedUsers(b.app, ['bsx-ada', 'bsx-ola', 'bsx-cyd']);
    ada = await adminOfNewOrg(b.app, 'bsx-ada', 'Org Sec A');
    accA = await addAccount(b, ada);
    cyd = await adminOfNewOrg(b.app, 'bsx-cyd', 'Org Sec B');
    accB = await addAccount(b, cyd);
    ola = await memberOf(b.app, ada.orgId, 'bsx-ola', 'operator');
  }, 120_000);
  afterAll(async () => { liveOff(); await shutdown(b); });

  beforeEach(async () => {
    liveOff();
    if (!b.mongoOn) return;
    for (const o of [ada, cyd]) {
      for (const c of ['vms', 'create_tombstones', 'kept_disk_holds', 'box_templates', 'audit', 'vm_operations'] as const) await b.store.for(o.orgId).collection(c as never).deleteMany({});
    }
    b.azure.clear();
    b.provisioner.fail = null;
    b.provisioner.calls = 0;
  });

  const col = (o: Actor, name: string) => b.store.for(o.orgId).collection(name as never);
  const docs = async (o: Actor, name: string, filter: Record<string, unknown> = {}) => (await col(o, name).find(filter as never).toArray()) as unknown as Doc[];
  /** A snapshot of every collection a side effect could land in, so "no side effect" is ASKED of the database. */
  const world = async (o: Actor) => {
    const out: Record<string, number> = {};
    for (const c of ['vms', 'create_tombstones', 'kept_disk_holds', 'box_templates', 'audit', 'vm_operations']) out[c] = await count(b, o.orgId, c as never);
    return out;
  };
  const body = (accountId: string, name: string, extra: Record<string, unknown> = {}) => ({ name, accountId, region: 'eastus', size: 'Standard_D2as_v5', maxPrice: -1, ...extra });
  const seedMock = async (o: Actor, accountId: string, name: string, over: Record<string, unknown> = {}): Promise<Doc> => {
    await b.store.ensureProvisioned(o.orgId);
    const id = 'v' + Math.random().toString(16).slice(2, 14);
    const doc = {
      _id: id, orgId: o.orgId, accountId, azureId: `/subscriptions/mock/resourceGroups/spot-rg/providers/Microsoft.Compute/virtualMachines/${id}`, name, resourceGroup: 'spot-rg',
      region: 'eastus', size: 'Standard_D2as_v5', priority: 'spot', maxPrice: -1, powerState: 'running', desiredState: 'running', project: null, tagsJson: {}, lastSeenAt: new Date(), ...over,
    };
    await col(o, 'vms').insertOne(doc as never);
    return doc;
  };
  const seedTemplate = async (o: Actor, accountId: string, over: Record<string, unknown> = {}): Promise<Doc> => {
    await b.store.ensureProvisioned(o.orgId);
    const id = 'tpl' + Math.random().toString(16).slice(2, 14).padEnd(24, '0');
    const t = {
      _id: id, orgId: o.orgId, id, versionId: 'tv' + 'a'.repeat(24), name: `t-${id.slice(3, 11)}`, nameLower: `t-${id.slice(3, 11)}`, requestId: uuid(), payloadHash: 'h',
      createdAt: new Date().toISOString(), createdBy: { userId: o.userId, label: 'x' }, source: { boxId: 'v-src', boxName: 'old', kind: 'real', azureId: vmArm('old'), vmId: 'g', deleteOperationIds: [] },
      settings: { accountId: { kind: 'known', value: accountId } }, os: { image: 'ubuntu-22.04', version: 'latest-at-create' }, reference: null, ...over,
    };
    await col(o, 'box_templates').insertOne(t as never);
    return t;
  };

  // ── the composition root ───────────────────────────────────────────────────────────────────────────────────────────
  describe('composition root: every consumer resolves the SAME journal instances', () => {
    it('the create path, the delete path, the kept-disk service and the reaper hold the one instance each (not an absent @Optional, not a local copy)', () => {
      const journey = b.app.get(CreateJourneyService);
      const priv = (o: unknown, k: string) => (o as Record<string, unknown>)[k];
      expect(priv(b.app.get(MtVmsService, { strict: false }), 'journey')).toBe(journey);
      expect(priv(b.app.get(MtReconcileService, { strict: false }), 'journey')).toBe(journey);
      expect(priv(b.app.get(MtVmOpsService, { strict: false }), 'boxTemplates')).toBe(b.app.get(BoxTemplatesService));
      expect(priv(b.app.get(MtVmOpsService, { strict: false }), 'attempts')).toBe(b.app.get(CreateAttemptsService));
      expect(priv(b.app.get(KeptDisksService, { strict: false }), 'reservation')).toBe(b.app.get(KeptDiskReservation));
      expect(priv(journey, 'attempts')).toBe(b.app.get(CreateAttemptsService));
      expect(priv(journey, 'reservation')).toBe(b.app.get(KeptDiskReservation));
      expect(priv(journey, 'holds')).toBe(b.app.get(KeptDiskHoldsRepo));
    });

    it('the template routes and the attempt-status route are mounted by the app itself (nothing is mounted beside it)', async () => {
      if (!b.mongoOn) return;
      await ada.agent.get('/api/mt/box-templates').expect(200);
      await ada.agent.get(`/api/mt/vms/attempts/${uuid()}`).expect(404); // unknown id: 404, never a 5xx
    });
  });

  // ── POST /mt/vms ───────────────────────────────────────────────────────────────────────────────────────────────────
  describe('POST /mt/vms (create)', () => {
    it('no session → refused, and nothing is created', async () => {
      const before = await world(ada);
      const anon = request.agent(b.app.getHttpServer());
      const csrf = (await anon.get('/api/auth/csrf').expect(200)).body.csrfToken as string;
      await anon.post('/api/mt/vms').set('x-csrf-token', csrf).send(body(accA.id, 'anon', { requestId: uuid() })).expect(401);
      await request(b.app.getHttpServer()).post('/api/mt/vms').send(body(accA.id, 'anon2', { requestId: uuid() })).expect((r) => { if (![401, 403].includes(r.status)) throw new Error(`got ${r.status}`); });
      expect(await world(ada)).toEqual(before);
      expect(b.provisioner.calls).toBe(0);
    });

    it('a session without the CSRF token → 403, nothing is created', async () => {
      const before = await world(ada);
      await ada.agent.post('/api/mt/vms').send(body(accA.id, 'no-csrf', { requestId: uuid() })).expect(403);
      expect(await world(ada)).toEqual(before);
    });

    it('an in-org OPERATOR (not an admin) → 403 — no row, no hold, no tombstone, no audit, no provisioner call', async () => {
      const before = await world(ada);
      await ola.agent.post('/api/mt/vms').set('x-csrf-token', ola.csrf).send(body(accA.id, 'op-create', { requestId: uuid() })).expect(403);
      expect(await world(ada)).toEqual(before);
      expect(b.provisioner.calls).toBe(0);
    });

    it('ANOTHER org\'s template id → 404 with the marker, and no hold, row or reference change (B\'s template is untouched)', async () => {
      const foreign = await seedTemplate(cyd, accB.id, { reference: { kind: 'kept', state: 'available' } });
      const before = await world(ada);
      const r = await ada.agent.post('/api/mt/vms').set('x-csrf-token', ada.csrf).send(body(accA.id, 'x-tpl', { requestId: uuid(), fromTemplate: { templateId: foreign._id, versionId: foreign.versionId } })).expect(404);
      expect(r.body.attempt).toBe('none');
      expect(await world(ada)).toEqual(before);
      expect((await docs(cyd, 'box_templates', { _id: foreign._id }))[0].reference).toEqual({ kind: 'kept', state: 'available' });
    });

    it('ANOTHER org\'s account id → 400 "no such account", marked, nothing created', async () => {
      const before = await world(ada);
      const r = await ada.agent.post('/api/mt/vms').set('x-csrf-token', ada.csrf).send(body(accB.id, 'x-acct', { requestId: uuid() })).expect(400);
      expect(r.body.attempt).toBe('none');
      expect(await world(ada)).toEqual(before);
    });

    it('a request id used by ANOTHER org does not dedupe, leak or collide: each org gets its own box and cannot read the other\'s attempt', async () => {
      const id = uuid();
      const a = (await ada.agent.post('/api/mt/vms').set('x-csrf-token', ada.csrf).send(body(accA.id, 'iso-a', { requestId: id })).expect(201)).body;
      const c = (await cyd.agent.post('/api/mt/vms').set('x-csrf-token', cyd.csrf).send(body(accB.id, 'iso-b', { requestId: id })).expect(201)).body;
      expect(c.id).not.toBe(a.id);
      expect(c.deduplicated).toBeUndefined();
      expect((await cyd.agent.get(`/api/mt/vms/attempts/${id}`).expect(200)).body.boxId).toBe(c.id);
      expect((await ada.agent.get(`/api/mt/vms/attempts/${id}`).expect(200)).body.boxId).toBe(a.id);
      expect(await docs(ada, 'vms', { name: 'iso-b' })).toHaveLength(0);
      expect(await docs(cyd, 'vms', { name: 'iso-a' })).toHaveLength(0);
    });

    it('a kept disk in a resource group the account was not granted → 400, no hold', async () => {
      liveOn();
      const before = await world(ada);
      const foreignDisk = '/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/someone-elses-rg/providers/Microsoft.Compute/disks/kept-1';
      await ada.agent.post('/api/mt/vms').set('x-csrf-token', ada.csrf).send(body(accA.id, 'foreign-rg', { requestId: uuid(), provisionMode: 'live', existingDataDiskId: foreignDisk })).expect(400);
      expect(await world(ada)).toEqual(before);
    });

    describe('malicious payloads → 400 and NO side effect', () => {
      const evil: Array<[string, () => Record<string, unknown> | string]> = [
        ['__proto__ at the top level', () => '{"name":"evil","accountId":"' + accA.id + '","region":"eastus","size":"Standard_D2as_v5","__proto__":{"polluted":true}}'],
        ['__proto__ inside fromTemplate', () => JSON.stringify({ ...body(accA.id, 'evil2', { requestId: uuid() }), fromTemplate: JSON.parse('{"templateId":"tpl' + 'a'.repeat(24) + '","versionId":"tv' + 'a'.repeat(24) + '","__proto__":{"x":1}}') })],
        ['constructor.prototype', () => '{"name":"evil3","accountId":"' + accA.id + '","region":"eastus","size":"Standard_D2as_v5","constructor":{"prototype":{"x":1}}}'],
        ['a 65-character name', () => body(accA.id, 'a'.repeat(65), { requestId: uuid() })],
        ['control characters in the name', () => body(accA.id, 'bad\u0000name', { requestId: uuid() })],
        ['a request id that is not a UUID', () => body(accA.id, 'evil4', { requestId: 'not-a-uuid' })],
        ['a request id with control characters', () => body(accA.id, 'evil5', { requestId: uuid() + '\n\u0007' })],
        ['a request id that is an object', () => body(accA.id, 'evil6', { requestId: { $ne: null } })],
        ['an unknown field in fromTemplate', () => body(accA.id, 'evil7', { requestId: uuid(), fromTemplate: { templateId: 'tpl' + 'a'.repeat(24), versionId: 'tv' + 'a'.repeat(24), extra: 1 } })],
        ['a template id that is not a template id', () => body(accA.id, 'evil8', { requestId: uuid(), fromTemplate: { templateId: '../../etc/passwd', versionId: 'tv' + 'a'.repeat(24) } })],
        ['a NoSQL operator as the template id', () => body(accA.id, 'evil9', { requestId: uuid(), fromTemplate: { templateId: { $gt: '' }, versionId: 'tv' + 'a'.repeat(24) } })],
        ['an oversized kept-disk id', () => body(accA.id, 'evil10', { requestId: uuid(), existingDataDiskId: 'd'.repeat(600) })],
        ['an unknown top-level field', () => body(accA.id, 'evil11', { requestId: uuid(), isAdmin: true })],
        ['a body nested far past any sane depth', () => { let o: Record<string, unknown> = { v: 1 }; for (let i = 0; i < 40; i++) o = { n: o }; return body(accA.id, 'evil12', { requestId: uuid(), schedule: o }); }],
      ];
      it.each(evil)('%s', async (_what, make) => {
        const before = await world(ada);
        const payload = make();
        const r = await ada.agent.post('/api/mt/vms').set('x-csrf-token', ada.csrf).set('content-type', 'application/json').send(typeof payload === 'string' ? payload : JSON.stringify(payload));
        expect(r.status).toBe(400);
        expect(await world(ada)).toEqual(before);
        expect(b.provisioner.calls).toBe(0);
        expect(({} as Record<string, unknown>).polluted).toBeUndefined(); // and nothing leaked into Object.prototype
      });
    });
  });

  // ── GET /mt/vms/attempts/:requestId ────────────────────────────────────────────────────────────────────────────────
  describe('GET /mt/vms/attempts/:requestId', () => {
    it('no session → 401', async () => {
      await request(b.app.getHttpServer()).get(`/api/mt/vms/attempts/${uuid()}`).expect(401);
    });
    it('an in-org operator → 403 (org-admin only)', async () => {
      await ola.agent.get(`/api/mt/vms/attempts/${uuid()}`).expect(403);
    });
    it('a malformed id → 400, never a query', async () => {
      await ada.agent.get('/api/mt/vms/attempts/not-a-uuid').expect(400);
      await ada.agent.get('/api/mt/vms/attempts/%24ne').expect(400);
    });
    it('another org\'s attempt → 404, indistinguishable from an unknown id', async () => {
      const id = uuid();
      await cyd.agent.post('/api/mt/vms').set('x-csrf-token', cyd.csrf).send(body(accB.id, 'b-only', { requestId: id })).expect(201);
      await ada.agent.get(`/api/mt/vms/attempts/${id}`).expect(404);
    });
  });

  // ── DELETE /mt/vms/:id ─────────────────────────────────────────────────────────────────────────────────────────────
  describe('DELETE /mt/vms/:id (delete with a template receipt and a disk choice)', () => {
    it('no session → refused; no CSRF → 403; an in-org operator → 403 — and the box stays, the template is untouched', async () => {
      const box = await seedMock(ada, accA.id, 'del-guarded');
      const tpl = await seedTemplate(ada, accA.id, { source: { boxId: box._id, boxName: box.name, kind: 'mock', azureId: box.azureId, vmId: '', deleteOperationIds: [] } });
      const before = await world(ada);
      await request(b.app.getHttpServer()).delete(`/api/mt/vms/${box._id}`).send({ templateReceipt: { templateId: tpl._id } }).expect((r) => { if (![401, 403].includes(r.status)) throw new Error(`got ${r.status}`); });
      await ada.agent.delete(`/api/mt/vms/${box._id}`).send({ templateReceipt: { templateId: tpl._id } }).expect(403);
      await ola.agent.delete(`/api/mt/vms/${box._id}`).set('x-csrf-token', ola.csrf).send({ templateReceipt: { templateId: tpl._id } }).expect(403);
      expect(await world(ada)).toEqual(before);
      expect((await docs(ada, 'box_templates', { _id: tpl._id }))[0].source.deleteOperationIds).toEqual([]);
    });

    it('ANOTHER org\'s box id → 404 and that box is untouched (no tombstone, no append, no audit in either org)', async () => {
      const theirs = await seedMock(cyd, accB.id, 'theirs', { createRequestId: uuid(), payloadHash: 'h' });
      const beforeB = await world(cyd);
      const beforeA = await world(ada);
      await ada.agent.delete(`/api/mt/vms/${theirs._id}`).set('x-csrf-token', ada.csrf).send({}).expect(404);
      expect(await world(cyd)).toEqual(beforeB);
      expect(await world(ada)).toEqual(beforeA);
    });

    it('a receipt naming ANOTHER org\'s template → 404, the box stays, the foreign template gets no appended id', async () => {
      const box = await seedMock(ada, accA.id, 'del-xorg');
      const foreign = await seedTemplate(cyd, accB.id, { source: { boxId: box._id, boxName: box.name, kind: 'mock', azureId: box.azureId, vmId: '', deleteOperationIds: [] } });
      const before = await world(ada);
      await ada.agent.delete(`/api/mt/vms/${box._id}`).set('x-csrf-token', ada.csrf).send({ templateReceipt: { templateId: foreign._id } }).expect(404);
      expect(await world(ada)).toEqual(before);
      expect((await docs(cyd, 'box_templates', { _id: foreign._id }))[0].source.deleteOperationIds).toEqual([]);
    });

    it('a receipt saved from a different box → 409, the box stays, nothing appended, no audit row', async () => {
      const box = await seedMock(ada, accA.id, 'del-wrong-box');
      const other = await seedMock(ada, accA.id, 'del-other-box');
      const tpl = await seedTemplate(ada, accA.id, { source: { boxId: other._id, boxName: other.name, kind: 'mock', azureId: other.azureId, vmId: '', deleteOperationIds: [] } });
      const before = await world(ada);
      await ada.agent.delete(`/api/mt/vms/${box._id}`).set('x-csrf-token', ada.csrf).send({ templateReceipt: { templateId: tpl._id } }).expect(409);
      expect(await world(ada)).toEqual(before);
      expect((await docs(ada, 'box_templates', { _id: tpl._id }))[0].source.deleteOperationIds).toEqual([]);
    });

    describe('malicious payloads → 400 and the box stays', () => {
      const evil: Array<[string, (box: Doc) => string]> = [
        ['__proto__ at the top level', () => '{"dataDisks":"keep","__proto__":{"polluted":true}}'],
        ['__proto__ inside the receipt', () => '{"templateReceipt":{"templateId":"tpl' + 'a'.repeat(24) + '","__proto__":{"x":1}}}'],
        ['constructor in a disk choice', () => '{"dataDiskIds":[{"id":"/subscriptions/s/resourceGroups/r/providers/Microsoft.Compute/disks/d","instanceId":"i","constructor":{"x":1}}]}'],
        ['a receipt that is not a template id', () => JSON.stringify({ templateReceipt: { templateId: '../../x' } })],
        ['a NoSQL operator as the receipt id', () => JSON.stringify({ templateReceipt: { templateId: { $ne: '' } } })],
        ['an unknown field in the receipt', () => JSON.stringify({ templateReceipt: { templateId: 'tpl' + 'a'.repeat(24), extra: 1 } })],
        ['a disk id that is not a managed-disk resource id', () => JSON.stringify({ dataDisks: 'delete', dataDiskIds: [{ id: 'not-an-arm-id', instanceId: 'i' }] })],
        ['a disk id pointing at another resource type', () => JSON.stringify({ dataDisks: 'delete', dataDiskIds: [{ id: '/subscriptions/s/resourceGroups/r/providers/Microsoft.Compute/virtualMachines/vm', instanceId: 'i' }] })],
        ['an empty instance id', () => JSON.stringify({ dataDisks: 'delete', dataDiskIds: [{ id: '/subscriptions/s/resourceGroups/r/providers/Microsoft.Compute/disks/d', instanceId: '' }] })],
        ['17 listed disks (the bound is 16)', () => JSON.stringify({ dataDisks: 'delete', dataDiskIds: Array.from({ length: 17 }, (_, i) => ({ id: `/subscriptions/s/resourceGroups/r/providers/Microsoft.Compute/disks/d${i}`, instanceId: 'i' })) })],
        ['dataDiskIds that is not an array', () => JSON.stringify({ dataDisks: 'delete', dataDiskIds: 'all' })],
        ['an unknown choice', () => JSON.stringify({ dataDisks: 'delete-everything' })],
        ['an unknown top-level field', () => JSON.stringify({ deleteDisks: true })],
      ];
      it.each(evil)('%s', async (_what, make) => {
        const box = await seedMock(ada, accA.id, 'del-evil-' + Math.random().toString(16).slice(2, 8));
        const before = await world(ada);
        const r = await ada.agent.delete(`/api/mt/vms/${box._id}`).set('x-csrf-token', ada.csrf).set('content-type', 'application/json').send(make(box));
        expect(r.status).toBe(400);
        expect(await world(ada)).toEqual(before);
        expect(await docs(ada, 'vms', { _id: box._id })).toHaveLength(1);
        expect(({} as Record<string, unknown>).polluted).toBeUndefined();
      });
    });
  });

  // ── DELETE /mt/disks/:id (the standalone kept-disk delete is now held) ─────────────────────────────────────────────
  describe('DELETE /mt/disks/:id and GET /mt/disks (holds)', () => {
    const kept = () => diskArm('kept-1');
    beforeEach(() => { b.azure.put({ kind: 'disk', id: kept(), inv: keptDiskInv('kept-1', accA.nonce) }); });
    const del = (a: Actor, id = kept()) => a.agent.delete(`/api/mt/disks/${encodeURIComponent(id)}`).set('x-csrf-token', a.csrf).send({ confirmName: 'kept-1', instanceId: 'uid-kept-1' });

    it('an in-org operator → 403: no hold taken, nothing sent to Azure', async () => {
      await del(ola).expect(403);
      expect(await docs(ada, 'kept_disk_holds')).toHaveLength(0);
      expect(b.azure.deleted).toEqual([]);
    });
    it('another org whose account reaches the SAME resource group but did not create the disk: refused (not the app\'s), no hold in either org, nothing sent', async () => {
      await del(cyd).expect(409);
      expect(await docs(ada, 'kept_disk_holds')).toHaveLength(0);
      expect(await docs(cyd, 'kept_disk_holds')).toHaveLength(0);
      expect(b.azure.deleted).toEqual([]);
    });
    it('a wrong typed name / a replaced instance is refused BEFORE any hold is taken', async () => {
      await ada.agent.delete(`/api/mt/disks/${encodeURIComponent(kept())}`).set('x-csrf-token', ada.csrf).send({ confirmName: 'nope', instanceId: 'uid-kept-1' }).expect(400);
      await ada.agent.delete(`/api/mt/disks/${encodeURIComponent(kept())}`).set('x-csrf-token', ada.csrf).send({ confirmName: 'kept-1', instanceId: 'another' }).expect(409);
      expect(await docs(ada, 'kept_disk_holds')).toHaveLength(0);
      expect(b.azure.deleted).toEqual([]);
    });
    it('the kept-disk list shows holds only to an org-admin of THIS org', async () => {
      await ola.agent.get('/api/mt/disks?state=kept').expect(403);
      const theirs = (await cyd.agent.get('/api/mt/disks?state=kept').expect(200)).body;
      expect(JSON.stringify(theirs)).not.toContain('kept-1');
    });
  });
});
