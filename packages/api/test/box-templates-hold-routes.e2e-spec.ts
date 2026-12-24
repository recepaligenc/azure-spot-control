import request from 'supertest';
import { FENCE_ABORT_MS } from '../src/org/mt-box-templates/hold-fence';
import { OPERATOR_RELEASE_RESIDUAL } from '../src/org/mt-box-templates/kept-disk-reservation.service';
import { adminOfNewOrg, count, memberOf, seedUsers, shutdown, type Actor } from './box-templates-harness';
import { addAccount, bootWired, diskArm, keptDiskInv, vmArm, type Wired } from './box-templates-wired-harness';

/**
 * REQ-BOX-TEMPLATE T6 — the two org-admin ways OUT of a stuck kept-disk hold (design §3.2 (e)):
 *   POST /mt/disks/:id/holds/release       the audited OPERATOR RELEASE of an `unconfirmed` attach hold
 *   POST /mt/disks/:id/holds/confirm-gone  "I deleted it in Azure" on a delete hold
 * Real Mongo, a fake Azure, nothing sent anywhere. Negative security first (global §5.5, §2 core 1): no session 401 · no CSRF 403 ·
 * operator 403 · another tenant's hold 404 · malformed/malicious input 400 — each asserting NO SIDE EFFECT (the hold is still there,
 * no audit row, no reference change) — then every refusal reason of §3.2 (e) as a 409, then the two accepted paths.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Doc = Record<string, any>;

describe('kept-disk hold routes — operator release and confirm-gone (e2e, real Mongo)', () => {
  let b: Wired;
  let ada: Actor; // org-admin of org A
  let ola: Actor; // an in-org OPERATOR of org A
  let cyd: Actor; // org-admin of ANOTHER org B whose account reaches the same resource group
  let accA: { id: string; nonce: string };
  let accB: { id: string; nonce: string };
  let seq = 0;

  const DISK = diskArm('kept-1');
  const INSTANCE = 'uid-kept-1';
  const LONG_AGO = () => new Date(Date.now() - 60 * 60_000);

  beforeAll(async () => {
    b = await bootWired();
    if (!b.mongoOn) return;
    await seedUsers(b.app, ['bhr-ada', 'bhr-ola', 'bhr-cyd']);
    ada = await adminOfNewOrg(b.app, 'bhr-ada', 'Org Hold Routes A');
    accA = await addAccount(b, ada);
    cyd = await adminOfNewOrg(b.app, 'bhr-cyd', 'Org Hold Routes B');
    accB = await addAccount(b, cyd);
    ola = await memberOf(b.app, ada.orgId, 'bhr-ola', 'operator');
  }, 120_000);
  afterAll(async () => { await shutdown(b); });

  beforeEach(async () => {
    if (!b.mongoOn) return;
    for (const o of [ada, cyd]) {
      await b.store.ensureProvisioned(o.orgId);
      for (const c of ['kept_disk_holds', 'box_templates', 'audit'] as const) await b.store.for(o.orgId).collection(c as never).deleteMany({});
    }
    b.azure.clear();
    b.azure.put({ kind: 'disk', id: DISK, inv: keptDiskInv('kept-1', accA.nonce) });
  });

  const col = (o: Actor, name: string) => b.store.for(o.orgId).collection(name as never);
  const docs = async (o: Actor, name: string, filter: Record<string, unknown> = {}) => (await col(o, name).find(filter as never).toArray()) as unknown as Doc[];
  const world = async (o: Actor) => ({
    holds: await count(b, o.orgId, 'kept_disk_holds'), audit: await count(b, o.orgId, 'audit'),
    templates: await docs(o, 'box_templates'),
  });

  /** A hold straight into org A's collection, as the writers / sweeper leave it. Defaults: an `unconfirmed` standalone attach, sent an hour ago. */
  async function seedHold(over: Doc = {}, o: Actor = ada, acct = accA): Promise<Doc> {
    seq += 1;
    const doc = {
      _id: `hold${String(seq).padStart(20, '0')}`, orgId: o.orgId, diskIdLower: DISK.toLowerCase(), instanceId: INSTANCE, accountId: acct.id,
      holder: `disk-attach:t6-${seq}`, purpose: 'attach', targetVm: vmArm('some-box'), templateRef: null, since: LONG_AGO(), expiresAt: LONG_AGO(),
      generation: 0, submittedAt: LONG_AGO(), lastRequest: 'possibly-sent', operations: [], doNotReuse: false, ...over,
    };
    await col(o, 'kept_disk_holds').insertOne(doc as never);
    return doc;
  }
  const url = (kind: 'release' | 'confirm-gone', disk = DISK) => `/api/mt/disks/${encodeURIComponent(disk)}/holds/${kind}`;
  const post = (a: Actor, kind: 'release' | 'confirm-gone', body: unknown = { instanceId: INSTANCE }, disk = DISK) =>
    a.agent.post(url(kind, disk)).set('x-csrf-token', a.csrf).send(body as never);
  const KINDS = ['release', 'confirm-gone'] as const;

  // ── negative security, both routes ───────────────────────────────────────────────────────────────────────────────────────────
  describe.each(KINDS)('POST …/holds/%s — negative security (no side effect on any refusal)', (kind) => {
    it('no session → 401; a session without the CSRF token → 403; an in-org OPERATOR → 403 — the hold, the audit and the reference are untouched', async () => {
      if (!b.mongoOn) return;
      await seedHold({ purpose: kind === 'release' ? 'attach' : 'delete', doNotReuse: kind === 'confirm-gone' });
      b.azure.remove(DISK);
      const before = await world(ada);
      const anon = request.agent(b.app.getHttpServer());
      const csrf = (await anon.get('/api/auth/csrf').expect(200)).body.csrfToken as string;
      await anon.post(url(kind)).set('x-csrf-token', csrf).send({ instanceId: INSTANCE }).expect(401);
      await ada.agent.post(url(kind)).send({ instanceId: INSTANCE }).expect(403);
      await post(ola, kind).expect(403);
      expect(await world(ada)).toEqual(before);
    });

    it('ANOTHER tenant\'s admin (an account reaching the very same resource group) → 404, indistinguishable from "no hold"; org A\'s hold and audit untouched, nothing written in org B', async () => {
      if (!b.mongoOn) return;
      await seedHold({ purpose: kind === 'release' ? 'attach' : 'delete', doNotReuse: kind === 'confirm-gone' });
      b.azure.remove(DISK);
      const beforeA = await world(ada);
      const beforeB = await world(cyd);
      await post(cyd, kind).expect(404);
      expect(await world(ada)).toEqual(beforeA);
      expect(await world(cyd)).toEqual(beforeB);
      expect(accB.id).not.toBe(accA.id);
    });

    it('a disk id outside every granted resource group → 404; a malformed disk id → 400 — nothing read, nothing written', async () => {
      if (!b.mongoOn) return;
      await seedHold();
      const before = await world(ada);
      const elsewhere = '/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/someone-elses-rg/providers/Microsoft.Compute/disks/kept-1';
      await post(ada, kind, { instanceId: INSTANCE }, elsewhere).expect(404);
      await post(ada, kind, { instanceId: INSTANCE }, 'not-an-arm-id').expect(400);
      await post(ada, kind, { instanceId: INSTANCE }, `${DISK}/../../x`).expect((r) => { if (![400, 404].includes(r.status)) throw new Error(`got ${r.status}`); });
      expect(await world(ada)).toEqual(before);
    });

    it('no hold on that disk instance → 404 (a hold on ANOTHER instance of the same address is not the one named)', async () => {
      if (!b.mongoOn) return;
      await seedHold({ instanceId: 'a-different-instance' });
      const before = await world(ada);
      await post(ada, kind, { instanceId: INSTANCE }).expect(404);
      expect(await world(ada)).toEqual(before);
    });

    describe('malicious bodies → 400, no side effect', () => {
      const evil: Array<[string, string]> = [
        ['__proto__ at the top level', '{"instanceId":"' + INSTANCE + '","__proto__":{"polluted":true}}'],
        ['constructor.prototype', '{"instanceId":"' + INSTANCE + '","constructor":{"prototype":{"x":1}}}'],
        ['a missing instance id', '{}'],
        ['an empty instance id', '{"instanceId":""}'],
        ['a 65-character instance id', JSON.stringify({ instanceId: 'i'.repeat(65) })],
        ['an instance id that is an object (NoSQL operator)', '{"instanceId":{"$ne":""}}'],
        ['an instance id that is an array', '{"instanceId":["a","b"]}'],
        ['an instance id that is a number', '{"instanceId":7}'],
        ['an unknown field', JSON.stringify({ instanceId: INSTANCE, force: true })],
        ['a body nested far past any sane depth', (() => { let o: Doc = { v: 1 }; for (let i = 0; i < 40; i++) o = { n: o }; return JSON.stringify({ instanceId: INSTANCE, ...o }); })()],
      ];
      it.each(evil)('%s', async (_what, raw) => {
        if (!b.mongoOn) return;
        await seedHold({ purpose: kind === 'release' ? 'attach' : 'delete', doNotReuse: kind === 'confirm-gone' });
        b.azure.remove(DISK);
        const before = await world(ada);
        const r = await ada.agent.post(url(kind)).set('x-csrf-token', ada.csrf).set('content-type', 'application/json').send(raw);
        expect(r.status).toBe(400);
        expect(await world(ada)).toEqual(before);
        expect(({} as Doc).polluted).toBeUndefined();
      });
    });
  });

  // ── DELETE /mt/disks/:id — the same trust-boundary gap, closed (was: a `__proto__` key was silently dropped, not refused) ────────
  describe('DELETE /mt/disks/:id — malicious bodies → 400, nothing held, nothing sent to Azure', () => {
    const evil: Array<[string, string]> = [
      ['__proto__ at the top level', '{"confirmName":"kept-1","instanceId":"' + INSTANCE + '","__proto__":{"polluted":true}}'],
      ['constructor.prototype', '{"confirmName":"kept-1","instanceId":"' + INSTANCE + '","constructor":{"prototype":{"x":1}}}'],
      ['a body nested far past any sane depth', (() => { let o: Doc = { v: 1 }; for (let i = 0; i < 40; i++) o = { n: o }; return JSON.stringify({ confirmName: 'kept-1', instanceId: INSTANCE, ...o }); })()],
    ];
    it.each(evil)('%s', async (_what, raw) => {
      if (!b.mongoOn) return;
      const before = await world(ada);
      const r = await ada.agent.delete(`/api/mt/disks/${encodeURIComponent(DISK)}`).set('x-csrf-token', ada.csrf).set('content-type', 'application/json').send(raw);
      expect(r.status).toBe(400);
      expect(await world(ada)).toEqual(before);
      expect(b.azure.deleted).toEqual([]);
      expect(b.azure.has(DISK)).toBe(true);
      expect(({} as Doc).polluted).toBeUndefined();
    });
  });

  // ── POST …/holds/release ─────────────────────────────────────────────────────────────────────────────────────────────────────
  describe('POST …/holds/release — offered ONLY under design §3.2 (e)', () => {
    const refused = async (hold: Doc, why: RegExp, mutateAzure?: () => void) => {
      mutateAzure?.();
      const before = await world(ada);
      const r = await post(ada, 'release').expect(409);
      expect(JSON.stringify(r.body)).toMatch(why);
      expect(await world(ada)).toEqual(before);
      expect(await docs(ada, 'kept_disk_holds', { _id: hold._id })).toHaveLength(1);
      expect(await docs(ada, 'audit', { action: 'kept-disk-hold-released-by-operator' })).toHaveLength(0);
    };

    it('the abort window since `submitted` has NOT passed → 409 "may still be in flight"', async () => {
      if (!b.mongoOn) return;
      await refused(await seedHold({ submittedAt: new Date(Date.now() - (FENCE_ABORT_MS - 10_000)) }), /still be in flight/);
    });
    it('the disk reads ATTACHED → 409', async () => {
      if (!b.mongoOn) return;
      await refused(await seedHold(), /attached/, () => b.azure.put({ kind: 'disk', id: DISK, inv: keptDiskInv('kept-1', accA.nonce, { attachedTo: vmArm('some-box'), diskState: 'Attached' }) }));
    });
    it('the disk is "Attached" by state even though Azure names no VM yet → 409 (a state other than Unattached is never released)', async () => {
      if (!b.mongoOn) return;
      await refused(await seedHold(), /attached/, () => b.azure.put({ kind: 'disk', id: DISK, inv: keptDiskInv('kept-1', accA.nonce, { diskState: 'Reserved' }) }));
    });
    it('Azure reports the disk Deleting → 409', async () => {
      if (!b.mongoOn) return;
      await refused(await seedHold(), /Deleting/, () => b.azure.put({ kind: 'disk', id: DISK, inv: keptDiskInv('kept-1', accA.nonce, { provisioningState: 'Deleting' }) }));
    });
    it('the disk is gone → 409 (nothing to release a hold on)', async () => {
      if (!b.mongoOn) return;
      await refused(await seedHold(), /gone/, () => b.azure.remove(DISK));
    });
    it('a DIFFERENT instance now holds the address → the instance the hold names is gone → 409, the hold stays', async () => {
      if (!b.mongoOn) return;
      await refused(await seedHold(), /gone/, () => b.azure.put({ kind: 'disk', id: DISK, inv: keptDiskInv('kept-1', accA.nonce, { instanceId: 'uid-replacement' }) }));
    });
    it('the read FAILS → 409 "could not be read" — an unreadable disk is never read as unattached', async () => {
      if (!b.mongoOn) return;
      await refused(await seedHold(), /could not be read/, () => b.azure.unreadable.add(DISK.toLowerCase()));
    });
    it('the hold is not unconfirmed (an operation was recorded; or nothing was ever sent) → 409', async () => {
      if (!b.mongoOn) return;
      await refused(await seedHold({ operations: [{ url: 'op://1', recordedAt: LONG_AGO() }] }), /not unconfirmed/);
      await col(ada, 'kept_disk_holds').deleteMany({});
      await refused(await seedHold({ submittedAt: null }), /not unconfirmed/);
    });
    it('a DELETE hold is never released this way → 409, even a doNotReuse one whose disk still reads unattached', async () => {
      if (!b.mongoOn) return;
      await refused(await seedHold({ purpose: 'delete', targetVm: null, doNotReuse: true }), /never released for reuse/);
    });

    it('accepted: the window has passed and the disk reads unattached → 200, the hold is released, ONE audit row names the residual, nothing was sent to Azure', async () => {
      if (!b.mongoOn) return;
      const hold = await seedHold();
      const listed = (await ada.agent.get('/api/mt/disks?state=kept').expect(200)).body as { disks: Array<{ id: string; heldBy?: { operatorAction?: string | null } | null }> };
      expect(listed.disks.find((d) => d.id.toLowerCase() === DISK.toLowerCase())?.heldBy?.operatorAction).toBe('release'); // the card is told the way out is OFFERED
      const r = await post(ada, 'release').expect(200);
      expect(r.body).toEqual({ released: true, residual: OPERATOR_RELEASE_RESIDUAL });
      expect(await docs(ada, 'kept_disk_holds', { _id: hold._id })).toHaveLength(0);
      const audit = await docs(ada, 'audit', { action: 'kept-disk-hold-released-by-operator' });
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({ actorUserId: ada.userId, vmAzureId: DISK.toLowerCase() });
      expect(audit[0].detail).toContain(OPERATOR_RELEASE_RESIDUAL);
      expect(b.azure.deleted).toEqual([]); // a release writes nothing to Azure
      // and the card no longer says the disk is held
      const view = (await ada.agent.get('/api/mt/disks?state=kept').expect(200)).body as { disks: Array<{ id: string; heldBy?: unknown }> };
      expect(view.disks.find((d) => d.id.toLowerCase() === DISK.toLowerCase())?.heldBy ?? null).toBeNull();
    });

    it('accepted for a CREATE-FROM-TEMPLATE hold: the single-use reference goes back from reserved to available (the disk is free to be used again)', async () => {
      if (!b.mongoOn) return;
      const hold = await seedHold({ purpose: 'create', templateRef: { templateId: 'tplT6', versionId: 'tvT6' } });
      await col(ada, 'box_templates').insertOne({ _id: 'tplT6', orgId: ada.orgId, id: 'tplT6', versionId: 'tvT6', reference: { kind: 'kept', state: 'reserved', holdId: hold._id } } as never);
      await post(ada, 'release').expect(200);
      expect((await docs(ada, 'box_templates', { _id: 'tplT6' }))[0].reference).toEqual({ kind: 'kept', state: 'available' });
      expect(await docs(ada, 'kept_disk_holds', { _id: hold._id })).toHaveLength(0);
    });

    it('a second release of the same hold is 404 (already released), writing no second audit row', async () => {
      if (!b.mongoOn) return;
      await seedHold();
      await post(ada, 'release').expect(200);
      await post(ada, 'release').expect(404);
      expect(await docs(ada, 'audit', { action: 'kept-disk-hold-released-by-operator' })).toHaveLength(1);
    });
  });

  // ── POST …/holds/confirm-gone ────────────────────────────────────────────────────────────────────────────────────────────────
  describe('POST …/holds/confirm-gone — "I deleted it in Azure", accepted only when the read shows it gone', () => {
    const del = (over: Doc = {}) => seedHold({ purpose: 'delete', targetVm: null, doNotReuse: true, ...over });

    it('the disk is STILL THERE → 409, the hold stays, no audit row', async () => {
      if (!b.mongoOn) return;
      const hold = await del();
      const before = await world(ada);
      const r = await post(ada, 'confirm-gone').expect(409);
      expect(JSON.stringify(r.body)).toMatch(/still shows the disk/);
      expect(await world(ada)).toEqual(before);
      expect(await docs(ada, 'kept_disk_holds', { _id: hold._id })).toHaveLength(1);
    });
    it('the read FAILS → 409 "could not be read", the hold stays — an unreadable disk is never read as gone', async () => {
      if (!b.mongoOn) return;
      await del();
      b.azure.unreadable.add(DISK.toLowerCase());
      const before = await world(ada);
      const r = await post(ada, 'confirm-gone').expect(409);
      expect(JSON.stringify(r.body)).toMatch(/could not be read/);
      expect(await world(ada)).toEqual(before);
    });
    it('a hold that is not a delete hold → 409 (an attach hold is released by the other route, never by "I deleted it")', async () => {
      if (!b.mongoOn) return;
      await seedHold();
      b.azure.remove(DISK);
      const before = await world(ada);
      const r = await post(ada, 'confirm-gone').expect(409);
      expect(JSON.stringify(r.body)).toMatch(/not a delete hold/);
      expect(await world(ada)).toEqual(before);
    });

    it('accepted: Azure answers 404 for the disk → 200, the hold is cleared, ONE audit row, nothing sent to Azure', async () => {
      if (!b.mongoOn) return;
      const hold = await del();
      b.azure.remove(DISK);
      const r = await post(ada, 'confirm-gone').expect(200);
      expect(r.body).toEqual({ cleared: true });
      expect(await docs(ada, 'kept_disk_holds', { _id: hold._id })).toHaveLength(0);
      const audit = await docs(ada, 'audit', { action: 'kept-disk-delete-confirmed-gone' });
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({ actorUserId: ada.userId, vmAzureId: DISK.toLowerCase() });
      expect(b.azure.deleted).toEqual([]);
    });
    it('accepted: a DIFFERENT instance now holds the address — the deleted instance is gone (identity-bound, like the status read)', async () => {
      if (!b.mongoOn) return;
      const hold = await del();
      b.azure.put({ kind: 'disk', id: DISK, inv: keptDiskInv('kept-1', accA.nonce, { instanceId: 'uid-replacement' }) });
      await post(ada, 'confirm-gone').expect(200);
      expect(await docs(ada, 'kept_disk_holds', { _id: hold._id })).toHaveLength(0);
    });
  });
});
