import request from 'supertest';
import { CHECKED_IN_AZURE_CONSEQUENCE } from '../src/org/mt-box-templates/create-attempts.service';
import { CreateTombstonesRepo } from '../src/org/mt-box-templates/create-tombstones.repo';
import { adminOfNewOrg, boot, count, memberOf, rows, seedBox, seedUsers, shutdown, type Actor, type Booted } from './box-templates-harness';

/**
 * REQ-BOX-TEMPLATE — negative-security coverage of every template route, against REAL Mongo (global §2 core 1, §5.5):
 *  - no session → 401 (a mutating call with no CSRF token → 403 first; both are the same rejection: the handler never ran);
 *  - the wrong role in the SAME org → 403 (an operator may READ templates, never save/rename/delete, never read an attempt);
 *  - a missing CSRF token on an authenticated org-admin → 403;
 *  - a cross-org id (template, box, attempt) → 404 — distinct from the role 403, and never a leak;
 *  - a malicious body (`__proto__`, oversized name, control characters, a wrong type) → 400/413;
 * and EVERY rejection asserts NO SIDE EFFECT: no template row, no audit row, no hold, no tombstone.
 */
const U = { e: 'bta-erin', f: 'bta-frank', g: 'bta-gary' };
const RID = (n: number) => `3f2b8c1e-4d5a-4b6c-8d7e-${String(n).padStart(12, '0')}`;
const VALID = (boxId: string, n = 1) => ({ boxId, name: `tpl-${n}`, requestId: RID(n), dataDiskChoice: 'none', sshKey: { kind: 'none' } });

describe('box templates — adversarial HTTP (e2e, real Mongo)', () => {
  let b: Booted;
  let erin: Actor; // org E's admin, owns a box and a template
  let frank: Actor; // org F's admin — a stranger to org E
  let gary: Actor; // operator inside org E
  let boxE: { _id: string };
  let tplE: string;

  beforeAll(async () => {
    b = await boot();
    if (!b.mongoOn) return;
    await seedUsers(b.app, Object.values(U));
    erin = await adminOfNewOrg(b.app, U.e, 'Org E');
    frank = await adminOfNewOrg(b.app, U.f, 'Org F');
    gary = await memberOf(b.app, erin.orgId, U.g, 'operator');
    boxE = await seedBox(b, erin.orgId, { _id: 'vbox-e', name: 'box-e' });
    const res = await erin.agent.post('/api/mt/box-templates').set('x-csrf-token', erin.csrf).send(VALID('vbox-e', 100)).expect(201);
    tplE = res.body.id as string;
  }, 120_000);
  afterAll(() => shutdown(b));

  /** Everything a rejected call must leave untouched, in BOTH orgs. */
  async function snapshot() {
    const one = async (o: Actor) => ({
      templates: await rows(b, o.orgId, 'box_templates'), audit: await count(b, o.orgId, 'audit'), holds: await count(b, o.orgId, 'kept_disk_holds'),
      tombstones: await count(b, o.orgId, 'create_tombstones'), vms: await rows(b, o.orgId, 'vms'),
    });
    return { e: await one(erin), f: await one(frank) };
  }
  const expectUnchanged = async (before: Awaited<ReturnType<typeof snapshot>>) => expect(await snapshot()).toEqual(before);

  const server = () => b.app.getHttpServer();

  it('every route rejects an unauthenticated request (401, or 403 from CSRF which runs first) — nothing is written', async () => {
    if (!b.mongoOn) return;
    const before = await snapshot();
    const t = tplE;
    for (const [m, url] of [['get', '/api/mt/box-templates'], ['get', `/api/mt/box-templates/${t}`], ['get', `/api/mt/box-templates/${t}/start-again`], ['get', `/api/mt/vms/attempts/${RID(1)}`]] as const) {
      await request(server())[m](url).expect(401);
    }
    for (const [m, url, body] of [['post', '/api/mt/box-templates', VALID('vbox-e', 2)], ['patch', `/api/mt/box-templates/${t}`, { name: 'hijack' }], ['delete', `/api/mt/box-templates/${t}`, {}]] as const) {
      await request(server())[m](url).send(body).expect((r) => { if (r.status !== 401 && r.status !== 403) throw new Error(`${m} ${url}: expected 401|403, got ${r.status}`); });
    }
    await expectUnchanged(before);
  });

  it('a mutating call without a CSRF token is 403 even for the org-admin — nothing is written', async () => {
    if (!b.mongoOn) return;
    const before = await snapshot();
    await erin.agent.post('/api/mt/box-templates').send(VALID('vbox-e', 3)).expect(403);
    await erin.agent.patch(`/api/mt/box-templates/${tplE}`).send({ name: 'x' }).expect(403);
    await erin.agent.delete(`/api/mt/box-templates/${tplE}`).expect(403);
    await expectUnchanged(before);
  });

  it('wrong role in the SAME org: an operator is 403 on save / rename / delete / attempt-status, but may READ templates', async () => {
    if (!b.mongoOn) return;
    const before = await snapshot();
    await gary.agent.post('/api/mt/box-templates').set('x-csrf-token', gary.csrf).send(VALID('vbox-e', 4)).expect(403);
    await gary.agent.patch(`/api/mt/box-templates/${tplE}`).set('x-csrf-token', gary.csrf).send({ name: 'x' }).expect(403);
    await gary.agent.delete(`/api/mt/box-templates/${tplE}`).set('x-csrf-token', gary.csrf).expect(403);
    await gary.agent.get(`/api/mt/vms/attempts/${RID(1)}`).expect(403);
    await expectUnchanged(before);
    // …but a member may list, open Details and read the Start-again prefill (no buttons, no mutation)
    expect((await gary.agent.get('/api/mt/box-templates').expect(200)).body).toHaveLength(1);
    await gary.agent.get(`/api/mt/box-templates/${tplE}`).expect(200);
    b.kept.next = { state: 'gone' };
    await gary.agent.get(`/api/mt/box-templates/${tplE}/start-again`).expect(200);
    await expectUnchanged(before);
  });

  it('cross-tenant: org F names org E\'s template / box / attempt → 404 on every route, org E untouched, org F gains nothing', async () => {
    if (!b.mongoOn) return;
    const before = await snapshot();
    await frank.agent.get(`/api/mt/box-templates/${tplE}`).expect(404);
    await frank.agent.get(`/api/mt/box-templates/${tplE}/start-again`).expect(404);
    await frank.agent.patch(`/api/mt/box-templates/${tplE}`).set('x-csrf-token', frank.csrf).send({ name: 'stolen' }).expect(404);
    await frank.agent.delete(`/api/mt/box-templates/${tplE}`).set('x-csrf-token', frank.csrf).expect(404);
    // org E's REAL box id, named by org F's admin (a made-up id would 404 even with a broken tenant lookup)
    expect(boxE._id).toBe('vbox-e');
    await frank.agent.post('/api/mt/box-templates').set('x-csrf-token', frank.csrf).send(VALID('vbox-e', 5)).expect(404);
    await frank.agent.get(`/api/mt/vms/attempts/${RID(7)}`).expect(404);
    expect((await frank.agent.get('/api/mt/box-templates').expect(200)).body).toEqual([]);
    await expectUnchanged(before);
    // …and the owner still has its template, name intact
    expect((await erin.agent.get(`/api/mt/box-templates/${tplE}`).expect(200)).body.name).toBe('tpl-100');
  });

  it('cross-tenant on the request id: two orgs may use the SAME request id independently (each org\'s own collection)', async () => {
    if (!b.mongoOn) return;
    await seedBox(b, frank.orgId, { _id: 'vbox-f', name: 'box-f' });
    const same = RID(900);
    const e = await erin.agent.post('/api/mt/box-templates').set('x-csrf-token', erin.csrf).send({ ...VALID('vbox-e', 900), name: 'shared-id-e' }).expect(201);
    const f = await frank.agent.post('/api/mt/box-templates').set('x-csrf-token', frank.csrf).send({ ...VALID('vbox-f', 900), name: 'shared-id-f' }).expect(201);
    expect(e.body.id).not.toBe(f.body.id);
    expect(same).toBe(RID(900));
    expect((await frank.agent.get('/api/mt/box-templates').expect(200)).body.map((t: { name: string }) => t.name)).toEqual(['shared-id-f']);
  });

  describe('malicious payloads → 400 (413 when too large), no template row, no audit row, no hold', () => {
    const post = (agent: Actor, raw: string | object) => {
      const r = agent.agent.post('/api/mt/box-templates').set('x-csrf-token', agent.csrf);
      return typeof raw === 'string' ? r.set('content-type', 'application/json').send(raw) : r.send(raw);
    };

    it.each([
      ['a literal __proto__ key (raw JSON)', () => `{"boxId":"vbox-e","name":"pp","requestId":"${RID(11)}","dataDiskChoice":"none","sshKey":{"kind":"none"},"__proto__":{"polluted":true}}`],
      ['a nested __proto__ key', () => `{"boxId":"vbox-e","name":"pp","requestId":"${RID(12)}","dataDiskChoice":"none","sshKey":{"kind":"none","__proto__":{"polluted":true}}}`],
      ['a constructor.prototype key', () => `{"boxId":"vbox-e","name":"pp","requestId":"${RID(13)}","dataDiskChoice":"none","sshKey":{"kind":"none"},"constructor":{"prototype":{"polluted":true}}}`],
      ['an oversized name', () => JSON.stringify({ ...VALID('vbox-e', 14), name: 'x'.repeat(5000) })],
      ['a name with control characters', () => JSON.stringify({ ...VALID('vbox-e', 15), name: 'a\u0000b\u0007' })],
      ['an uppercase / unicode name', () => JSON.stringify({ ...VALID('vbox-e', 16), name: 'DÉV' })],
      ['a name of the wrong type', () => JSON.stringify({ ...VALID('vbox-e', 17), name: { $ne: null } })],
      ['a request id that is not a UUID', () => JSON.stringify({ ...VALID('vbox-e', 18), requestId: 'abc' })],
      ['a data-disk choice outside the enum', () => JSON.stringify({ ...VALID('vbox-e', 19), dataDiskChoice: 'wipe' })],
      ['a NoSQL operator as the box id', () => JSON.stringify({ ...VALID('vbox-e', 20), boxId: { $ne: '' } })],
      ['a path-traversal key id', () => JSON.stringify({ ...VALID('vbox-e', 21), sshKey: { kind: 'saved', keyId: '../../etc/passwd' } })],
      ['an unknown field', () => JSON.stringify({ ...VALID('vbox-e', 22), isAdmin: true })],
      ['a deeply nested body', () => '{"a":'.repeat(50) + '1' + '}'.repeat(50)],
      ['a body that is not an object', () => '[1,2,3]'],
    ])('POST: %s', async (_n, raw) => {
      if (!b.mongoOn) return;
      const before = await snapshot();
      const res = await post(erin, raw());
      expect([400, 413]).toContain(res.status);
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
      await expectUnchanged(before);
    });

    it('an oversized request body is refused (400/413), never a 5xx, nothing written', async () => {
      if (!b.mongoOn) return;
      const before = await snapshot();
      const res = await post(erin, JSON.stringify({ ...VALID('vbox-e', 30), padding: 'x'.repeat(300_000) }));
      expect([400, 413]).toContain(res.status);
      await expectUnchanged(before);
    });

    it.each([
      ['rename to an uppercase name', { name: 'Hello' }],
      ['rename to an oversized name', { name: 'x'.repeat(65) }],
      ['rename with an extra field', { name: 'ok-name', requestId: 'x' }],
      ['rename with a control character', { name: 'a\u0001' }],
      ['rename with no name', {}],
    ])('PATCH: %s', async (_n, body) => {
      if (!b.mongoOn) return;
      const before = await snapshot();
      await erin.agent.patch(`/api/mt/box-templates/${tplE}`).set('x-csrf-token', erin.csrf).send(body).expect(400);
      await expectUnchanged(before);
    });

    it('PATCH with a __proto__ key is a 400', async () => {
      if (!b.mongoOn) return;
      const before = await snapshot();
      await erin.agent.patch(`/api/mt/box-templates/${tplE}`).set('x-csrf-token', erin.csrf).set('content-type', 'application/json')
        .send('{"name":"fine-name","__proto__":{"polluted":true}}').expect(400);
      await expectUnchanged(before);
    });

    it.each([['not-a-template'], ['tpl'], ['%7B%22%24ne%22%3Anull%7D'], ['tpl' + 'g'.repeat(24)]])('a malformed template id %s → 400 on read, rename and delete', async (bad) => {
      if (!b.mongoOn) return;
      const before = await snapshot();
      await erin.agent.get(`/api/mt/box-templates/${bad}`).expect(400);
      await erin.agent.patch(`/api/mt/box-templates/${bad}`).set('x-csrf-token', erin.csrf).send({ name: 'x' }).expect(400);
      await erin.agent.delete(`/api/mt/box-templates/${bad}`).set('x-csrf-token', erin.csrf).expect(400);
      await expectUnchanged(before);
    });

    it('a malformed attempt id → 400', async () => {
      if (!b.mongoOn) return;
      await erin.agent.get('/api/mt/vms/attempts/not-a-uuid').expect(400);
      await erin.agent.get('/api/mt/vms/attempts/' + 'x'.repeat(500)).expect(400);
    });
  });

  // ── POST /mt/vms/attempts/:requestId/checked — the audited operator action (T8; §2 core 1) ─────────────────────────────
  describe('POST /mt/vms/attempts/:requestId/checked (Mark as checked in Azure)', () => {
    const CHECKED = (id: string) => `/api/mt/vms/attempts/${id}/checked`;
    const tombs = () => b.app.get(CreateTombstonesRepo, { strict: false });
    const seedReaped = (requestId: string, state: 'reaped-unresolved' | 'deleted' = 'reaped-unresolved') =>
      tombs().write(erin.ctx, { requestId, state, payloadHash: 'h', accountId: 'accX', boxName: 'lost', boxId: 'reaped-row', error: null, fromTemplate: null, createProgress: null });
    const record = async (requestId: string) => (await rows(b, erin.orgId, 'create_tombstones', { requestId }))[0] as unknown as { resolved: boolean; appends: Array<{ kind: string; detail: string }> };
    const checkedAudit = (org: Actor) => rows(b, org.orgId, 'audit', { action: 'create-attempt-checked-by-operator' });
    const clean = async () => { for (const o of [erin, frank]) for (const c of ['create_tombstones', 'audit'] as const) await b.store.for(o.orgId).collection(c as never).deleteMany({}); };
    beforeEach(async () => { if (b.mongoOn) await clean(); });
    afterAll(async () => { if (b.mongoOn) await clean(); });

    it('no session → refused (401, or 403 from CSRF which runs first); no CSRF token → 403 — the record stays open, no audit row', async () => {
      if (!b.mongoOn) return;
      const id = RID(60); await seedReaped(id);
      const before = await snapshot();
      await request(server()).post(CHECKED(id)).send({}).expect((r) => { if (r.status !== 401 && r.status !== 403) throw new Error(`expected 401|403, got ${r.status}`); });
      await erin.agent.post(CHECKED(id)).send({}).expect(403);
      expect(await record(id)).toMatchObject({ resolved: false, appends: [] });
      await expectUnchanged(before);
    });

    it('an in-org OPERATOR → 403: the record stays open, no audit row', async () => {
      if (!b.mongoOn) return;
      const id = RID(61); await seedReaped(id);
      const before = await snapshot();
      await gary.agent.post(CHECKED(id)).set('x-csrf-token', gary.csrf).send({}).expect(403);
      expect(await record(id)).toMatchObject({ resolved: false, appends: [] });
      expect(await checkedAudit(erin)).toHaveLength(0);
      await expectUnchanged(before);
    });

    it('ANOTHER org\'s request id → 404 (the same as an unknown id): org E\'s record is untouched, org F gains no audit row', async () => {
      if (!b.mongoOn) return;
      const id = RID(62); await seedReaped(id);
      const before = await snapshot();
      await frank.agent.post(CHECKED(id)).set('x-csrf-token', frank.csrf).send({}).expect(404);
      await erin.agent.post(CHECKED(RID(63))).set('x-csrf-token', erin.csrf).send({}).expect(404); // unknown to the caller's own org
      expect(await record(id)).toMatchObject({ resolved: false, appends: [] });
      expect(await checkedAudit(erin)).toHaveLength(0);
      expect(await checkedAudit(frank)).toHaveLength(0);
      await expectUnchanged(before);
    });

    it.each([
      ['a malformed id', () => ({ url: CHECKED('not-a-uuid'), raw: '{}' })],
      ['an id that is a NoSQL operator', () => ({ url: CHECKED('%24ne'), raw: '{}' })],
      ['an unknown field in the body', () => ({ url: CHECKED(RID(64)), raw: '{"isAdmin":true}' })],
      ['a __proto__ key in the body', () => ({ url: CHECKED(RID(64)), raw: '{"__proto__":{"polluted":true}}' })],
      ['a constructor.prototype key in the body', () => ({ url: CHECKED(RID(64)), raw: '{"constructor":{"prototype":{"polluted":true}}}' })],
      ['a deeply nested body', () => ({ url: CHECKED(RID(64)), raw: '{"a":'.repeat(50) + '1' + '}'.repeat(50) })],
      ['a body that is an array', () => ({ url: CHECKED(RID(64)), raw: '[1,2,3]' })],
    ])('a malicious request → 400 and NO side effect: %s', async (_n, mk) => {
      if (!b.mongoOn) return;
      await seedReaped(RID(64));
      const before = await snapshot();
      const { url, raw } = mk();
      await erin.agent.post(url).set('x-csrf-token', erin.csrf).set('content-type', 'application/json').send(raw).expect(400);
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
      expect(await record(RID(64))).toMatchObject({ resolved: false, appends: [] });
      await expectUnchanged(before);
    });

    it('a `deleted` tombstone → 409 with a plain reason; nothing is written', async () => {
      if (!b.mongoOn) return;
      const id = RID(65); await seedReaped(id, 'deleted');
      const before = await snapshot();
      const res = await erin.agent.post(CHECKED(id)).set('x-csrf-token', erin.csrf).send({}).expect(409);
      expect(String(res.body.message)).toMatch(/not waiting for a check/);
      await expectUnchanged(before);
    });

    it('accepted: the record closes, ONE audit row names the request id and the consequence, it leaves the unresolved list, and the status says who closed it', async () => {
      if (!b.mongoOn) return;
      const id = RID(66); await seedReaped(id);
      expect(await tombs().countUnresolvedForAccount(erin.ctx, 'accX')).toBe(1);
      const res = await erin.agent.post(CHECKED(id)).set('x-csrf-token', erin.csrf).send({}).expect(200);
      expect(res.body).toEqual({ resolved: true, already: false });
      const rec = await record(id);
      expect(rec.resolved).toBe(true);
      expect(rec.appends).toHaveLength(1);
      expect(rec.appends[0]).toMatchObject({ kind: 'operator-checked', detail: CHECKED_IN_AZURE_CONSEQUENCE });
      const audit = await checkedAudit(erin) as unknown as Array<{ actorUserId: string; detail: string }>;
      expect(audit).toHaveLength(1);
      expect(audit[0].actorUserId).toBe(erin.userId);
      expect(audit[0].detail).toContain(id);
      expect(audit[0].detail).toContain(CHECKED_IN_AZURE_CONSEQUENCE);
      expect((await tombs().listUnresolved(erin.ctx)).map((r) => r.requestId)).not.toContain(id);
      expect(await tombs().countUnresolvedForAccount(erin.ctx, 'accX')).toBe(0);
      const st = await erin.agent.get(`/api/mt/vms/attempts/${id}`).expect(200);
      expect(st.body).toMatchObject({ requestId: id, state: 'reaped-unresolved', leftovers: [], resolvedBy: 'operator-checked' });
    });

    it('replay: a second press answers `already: true` and writes NOTHING more (still one audit row, one append)', async () => {
      if (!b.mongoOn) return;
      const id = RID(67); await seedReaped(id);
      await erin.agent.post(CHECKED(id)).set('x-csrf-token', erin.csrf).send({}).expect(200);
      const res = await erin.agent.post(CHECKED(id)).set('x-csrf-token', erin.csrf).send({}).expect(200);
      expect(res.body).toEqual({ resolved: true, already: true });
      expect(await checkedAudit(erin)).toHaveLength(1);
      expect((await record(id)).appends).toHaveLength(1);
    });

    it('two presses AT ONCE: exactly one closes it (one append, one audit row); the other reports `already`', async () => {
      if (!b.mongoOn) return;
      const id = RID(68); await seedReaped(id);
      const press = () => erin.agent.post(CHECKED(id)).set('x-csrf-token', erin.csrf).send({});
      const [a, c] = await Promise.all([press(), press()]);
      expect([a.status, c.status]).toEqual([200, 200]);
      expect([a.body.already, c.body.already].sort()).toEqual([false, true]);
      expect(await checkedAudit(erin)).toHaveLength(1);
      expect((await record(id)).appends).toHaveLength(1);
    });

    it('a record already closed by EVIDENCE answers `already: true` with no operator append and no audit row', async () => {
      if (!b.mongoOn) return;
      const id = RID(69); await seedReaped(id);
      await tombs().markResolved(erin.ctx, id, { at: new Date(), kind: 'discovered', detail: 'a discovered box carries this request id' });
      const res = await erin.agent.post(CHECKED(id)).set('x-csrf-token', erin.csrf).send({}).expect(200);
      expect(res.body).toEqual({ resolved: true, already: true });
      expect((await record(id)).appends.map((a) => a.kind)).toEqual(['discovered']);
      expect(await checkedAudit(erin)).toHaveLength(0);
      expect((await erin.agent.get(`/api/mt/vms/attempts/${id}`).expect(200)).body.resolvedBy).toBe('discovered');
    });
  });

  it('a save naming a box that does not exist in the caller\'s org is 404 and writes nothing', async () => {
    if (!b.mongoOn) return;
    const before = await snapshot();
    await erin.agent.post('/api/mt/box-templates').set('x-csrf-token', erin.csrf).send(VALID('vdoes-not-exist', 40)).expect(404);
    await expectUnchanged(before);
  });

  it('after all of that, the legitimate owner can still use the module (the rejections left no half-state)', async () => {
    if (!b.mongoOn) return;
    expect(await count(b, erin.orgId, 'box_templates')).toBeGreaterThanOrEqual(1);
    await erin.agent.get(`/api/mt/box-templates/${tplE}`).expect(200);
  });
});
