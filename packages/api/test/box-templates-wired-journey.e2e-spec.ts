import type { BoxTemplateDoc } from '../src/org/mt-box-templates/box-template.types';
import { adminOfNewOrg, count, rows, seedUsers, shutdown, type Actor } from './box-templates-harness';
import {
  addAccount, bootWired, diskArm, keptDiskInv, liveOff, liveOn, ORDER, uuid, vmArm,
  type Fail, type Wired,
} from './box-templates-wired-harness';

/**
 * REQ-BOX-TEMPLATE T4 — the create-attempt journal through the REAL create path (`POST /api/mt/vms`), real Mongo, every Azure
 * edge a fake (see the harness). Every row of design §5 as a test of the wired route, with a failure injected at every
 * checkpoint of every resource (AC6/AC14/AC13), and the kept-disk reference and hold through the real attach (AC15 x).
 *
 * The live branch of the SERVICE (a kept disk) needs the live switches on; they are on only in the tests that need them, and the
 * provisioner they would reach is the fake — nothing here can create a VM or spend money.
 */
const BODY = (accountId: string, name: string, extra: Record<string, unknown> = {}) => ({
  name, accountId, region: 'eastus', size: 'Standard_D2as_v5', maxPrice: -1, ...extra,
});
const LIVE_BODY = (accountId: string, name: string, extra: Record<string, unknown> = {}) => ({
  ...BODY(accountId, name), provisionMode: 'live', sshPublicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIB3BJ2mZ4pYQZ7f8Q2n9X1o5T6u7v8w9x0y1z2A3b4C5 dev@laptop',
  sshSourceCidr: '203.0.113.7/32', ...extra,
});

describe('box templates — the create journal through the real route (e2e, real Mongo)', () => {
  let b: Wired;
  let ada: Actor;
  let acct: { id: string; nonce: string };

  beforeAll(async () => {
    b = await bootWired();
    if (!b.mongoOn) return;
    // Own the listener for the suite: Supertest's per-request auto-close otherwise makes a losing
    // request wait for the held winner's connection to close before its already-sent 409 resolves.
    await b.app.listen(0, '127.0.0.1');
    await seedUsers(b.app, ['btw-ada', 'btw-bob']);
    ada = await adminOfNewOrg(b.app, 'btw-ada', 'Org Wired Journey');
    acct = await addAccount(b, ada);
  }, 120_000);
  afterAll(async () => { liveOff(); await shutdown(b); });

  beforeEach(async () => {
    liveOff();
    if (!b.mongoOn) return;
    for (const c of ['vms', 'create_tombstones', 'kept_disk_holds', 'box_templates', 'audit'] as const) await b.store.for(ada.orgId).collection(c).deleteMany({});
    b.azure.clear();
    b.provisioner.fail = null;
    b.provisioner.block = null;
    b.provisioner.stuckOnCompensate.clear();
    b.provisioner.calls = 0;
  });

  const create = (body: Record<string, unknown>) => ada.agent.post('/api/mt/vms').set('x-csrf-token', ada.csrf).send(body);
  const status = (requestId: string) => ada.agent.get(`/api/mt/vms/attempts/${requestId}`);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type Doc = Record<string, any>;
  const vmRows = async (filter: Record<string, unknown> = {}) => (await rows(b, ada.orgId, 'vms', filter)) as unknown as Doc[];
  const tombstones = async (filter: Record<string, unknown> = {}) => (await rows(b, ada.orgId, 'create_tombstones', filter)) as unknown as Doc[];
  const holds = async () => (await rows(b, ada.orgId, 'kept_disk_holds')) as unknown as Doc[];

  // ── §5 row 1 and the replay answers ────────────────────────────────────────────────────────────────────────────────
  describe('replay: a retry after a lost answer finds its first attempt', () => {
    it('same id, same payload → the SAME box with deduplicated:true (200); exactly one box, one create audit row', async () => {
      const id = uuid();
      const first = await create(BODY(acct.id, 'dup-one', { requestId: id })).expect(201);
      expect(first.body).toMatchObject({ name: 'dup-one', createRequestId: id });
      expect(first.body.deduplicated).toBeUndefined();
      const again = await create(BODY(acct.id, 'dup-one', { requestId: id })).expect(200);
      expect(again.body).toMatchObject({ id: first.body.id, name: 'dup-one', deduplicated: true });
      expect(await vmRows({ name: 'dup-one' })).toHaveLength(1);
      expect(await rows(b, ada.orgId, 'audit', { action: 'vm.create' })).toHaveLength(1);
      expect(b.provisioner.calls).toBe(1); // the retry never reached the provisioner
      expect((await status(id).expect(200)).body).toMatchObject({ requestId: id, state: 'succeeded', boxId: first.body.id });
    });

    it('the same id with a DIFFERENT payload → 409 REQUEST_ID_REUSED and no second box', async () => {
      const id = uuid();
      await create(BODY(acct.id, 'reuse-a', { requestId: id })).expect(201);
      const r = await create(BODY(acct.id, 'reuse-b', { requestId: id })).expect(409);
      expect(r.body.code).toBe('REQUEST_ID_REUSED');
      expect(r.body.attempt).toBeUndefined(); // an attempt exists: the journal stays open
      expect(await vmRows({ name: 'reuse-b' })).toHaveLength(0);
      expect(await vmRows()).toHaveLength(1);
    });

    it('a replay is answered BEFORE the name gate: the retry of a finished create is a 200, not a "name already exists"', async () => {
      const id = uuid();
      await create(BODY(acct.id, 'gate-order', { requestId: id })).expect(201);
      // the name is taken now — and a NEW id with that name is refused at the name gate, with the marker
      const fresh = await create(BODY(acct.id, 'gate-order', { requestId: uuid() })).expect(409);
      expect(fresh.body.attempt).toBe('none');
      await create(BODY(acct.id, 'gate-order', { requestId: id })).expect(200);
    });

    it('the reservation row carries the id, the payload hash, the template and the expected-outcome manifest', async () => {
      const id = uuid();
      const tpl = await seedTemplate({ withKept: false });
      const r = await create(BODY(acct.id, 'manifest', { requestId: id, publicIp: false, dataDiskGb: 64, osDiskGb: 80, fromTemplate: { templateId: tpl._id, versionId: tpl.versionId } })).expect(201);
      const row = (await vmRows({ _id: r.body.id }))[0];
      expect(row).toMatchObject({
        createRequestId: id, payloadHash: expect.stringMatching(/^[0-9a-f]{64}$/), fromTemplate: { templateId: tpl._id, versionId: tpl.versionId },
        createProgress: { requested: { publicIp: false, dataDisk: { kind: 'new', sizeGb: 64, sku: 'Premium_LRS' }, osDiskGb: 80, size: 'Standard_D2as_v5', region: 'eastus' } },
      });
      // a create from a template is audited as a USE (C8), once, deterministic per request id
      expect(await rows(b, ada.orgId, 'audit', { action: 'box-template-used' })).toHaveLength(1);
      await create(BODY(acct.id, 'manifest', { requestId: id, publicIp: false, dataDiskGb: 64, osDiskGb: 80, fromTemplate: { templateId: tpl._id, versionId: tpl.versionId } })).expect(200);
      expect(await rows(b, ada.orgId, 'audit', { action: 'box-template-used' })).toHaveLength(1);
    });

    it('an id-less create is exactly today\'s: no journal fields on the row, no tombstone, no marker on a refusal', async () => {
      const ok = await create(BODY(acct.id, 'no-id')).expect(201);
      const row = (await vmRows({ _id: ok.body.id }))[0];
      for (const k of ['createRequestId', 'payloadHash', 'createProgress', 'fromTemplate', 'createState']) expect(row).not.toHaveProperty(k);
      const taken = await create(BODY(acct.id, 'no-id')).expect(409);
      expect(taken.body.attempt).toBeUndefined();
      expect(await count(b, ada.orgId, 'create_tombstones')).toBe(0);
    });
  });

  // ── `attempt: 'none'`: the only signal that ends the browser's journal ─────────────────────────────────────────────
  describe('attempt:none — a rejection that left no attempt behind', () => {
    it('a body the validation pipe refuses (never reached the handler) carries the marker when it is journaled', async () => {
      const r = await create(BODY(acct.id, 'Bad Name', { requestId: uuid() })).expect(400);
      expect(r.body.attempt).toBe('none');
      expect(await vmRows()).toHaveLength(0);
      const noId = await create(BODY(acct.id, 'Bad Name')).expect(400);
      expect(noId.body.attempt).toBeUndefined(); // an id-less create has no journal to end
    });

    it('name taken · unknown account · bad size · over the plan cap — each before the reservation — carry the marker', async () => {
      await create(BODY(acct.id, 'taken-one')).expect(201);
      expect((await create(BODY(acct.id, 'taken-one', { requestId: uuid() })).expect(409)).body.attempt).toBe('none');
      expect((await create(BODY('no-such-account', 'x1', { requestId: uuid() })).expect(400)).body.attempt).toBe('none');
      expect((await create(BODY(acct.id, 'x2', { requestId: uuid(), size: 'Standard_Nope_v9' })).expect(400)).body.attempt).toBe('none');
      // the plan's server cap (402) is raised by the reservation itself — no row exists yet, so it is marked too
      const capped = await create(BODY(acct.id, 'x3', { requestId: uuid() })).expect(402);
      expect(capped.body).toMatchObject({ code: 'PLAN_LIMIT', attempt: 'none' });
      expect(await vmRows()).toHaveLength(1);
    });

    it('a create from a template without a request id is refused 400, unmarked (there is nothing to mark)', async () => {
      const tpl = await seedTemplate({ withKept: false });
      const r = await create(BODY(acct.id, 'tpl-noid', { fromTemplate: { templateId: tpl._id, versionId: tpl.versionId } })).expect(400);
      expect(r.body.attempt).toBeUndefined();
      expect(r.body.message).toMatch(/requestId/);
    });

    it('a template of ANOTHER org is a 404 with the marker, and creates nothing', async () => {
      const r = await create(BODY(acct.id, 'foreign-tpl', { requestId: uuid(), fromTemplate: { templateId: 'tpl' + 'a'.repeat(24), versionId: 'tv' + 'b'.repeat(24) } })).expect(404);
      expect(r.body.attempt).toBe('none');
      expect(await vmRows()).toHaveLength(0);
    });

    it('a stale template version is refused 409 TEMPLATE_VERSION_MISMATCH with the marker, before any spend', async () => {
      const tpl = await seedTemplate({ withKept: false });
      const r = await create(BODY(acct.id, 'stale-ver', { requestId: uuid(), fromTemplate: { templateId: tpl._id, versionId: 'tv' + 'c'.repeat(24) } })).expect(409);
      expect(r.body).toMatchObject({ code: 'TEMPLATE_VERSION_MISMATCH', attempt: 'none' });
      expect(await vmRows()).toHaveLength(0);
    });
  });

  // ── in flight, timeout, preflight ──────────────────────────────────────────────────────────────────────────────────
  describe('in flight / timeout / rejected before the first write', () => {
    it('a second submit of an attempt that is still being made → 409 CREATE_IN_PROGRESS (no second box); status says pending', async () => {
      const id = uuid();
      let release!: () => void;
      b.provisioner.block = new Promise<void>((r) => { release = r; });
      let entered!: () => void;
      const started = new Promise<void>(resolve => { entered = resolve; });
      const original = b.provisioner.provision.bind(b.provisioner);
      const spy = jest.spyOn(b.provisioner, 'provision').mockImplementation(async (...args) => { entered(); return original(...args); });
      const first = create(BODY(acct.id, 'slow', { requestId: id })).then(r => r);
      let deadline: ReturnType<typeof setTimeout> | undefined;
      let response: Awaited<typeof first> | undefined;
      try {
        // Observe actual entry, not a fixed two-second scheduling guess. A fast refusal is still a real failure.
        await Promise.race([started, first.then(r => { throw new Error(`Create ended before provisioner entry: HTTP ${r.status} ${r.body.code ?? ''}`); }),
          new Promise<never>((_resolve, reject) => { deadline = setTimeout(() => reject(new Error('Provisioner entry was not observed')), 10_000); })]);
        expect(b.provisioner.calls).toBe(1);
        const second = await create(BODY(acct.id, 'slow', { requestId: id })).expect(409);
        expect(second.body.code).toBe('CREATE_IN_PROGRESS');
        expect(second.body.attempt).toBeUndefined();
        expect((await status(id).expect(200)).body).toMatchObject({ state: 'pending', boxId: null });
      } finally {
        if (deadline) clearTimeout(deadline);
        release();
        try { response = await first; } finally { spy.mockRestore(); }
      }
      expect(response!.status).toBe(201);
      expect(await vmRows({ name: 'slow' })).toHaveLength(1);
      expect(b.provisioner.calls).toBe(1);
    });

    it('TWO concurrent submits of the same id: exactly one box, the other is told it is in progress (the unique index decides)', async () => {
      const id = uuid();
      let release!: () => void;
      b.provisioner.block = new Promise<void>((r) => { release = r; });
      const requests = [create(BODY(acct.id, 'race', { requestId: id })).then((r) => r), create(BODY(acct.id, 'race', { requestId: id })).then((r) => r)];
      let deadline: ReturnType<typeof setTimeout> | undefined;
      let responses: Awaited<(typeof requests)[number]>[] = [];
      try {
        // Hold the winning provision until the losing submit actually returns. A wall-clock delay can expire during
        // authentication under load, turning this into a valid completed-request replay instead of a concurrent race.
        const loser = await Promise.race([...requests, new Promise<never>((_resolve, reject) => {
          deadline = setTimeout(() => reject(new Error('concurrent create did not resolve while its winner was held')), 10_000);
        })]);
        expect(loser.status).toBe(409);
        expect(loser.body.code).toBe('CREATE_IN_PROGRESS');
      } finally {
        if (deadline) clearTimeout(deadline);
        release();
        const settled = await Promise.allSettled(requests); // Drain both even when the assertion/deadline failed.
        responses = settled.flatMap((r) => r.status === 'fulfilled' ? [r.value] : []);
      }
      expect(responses).toHaveLength(2);
      const [x, y] = responses;
      const statuses = [x.status, y.status].sort();
      expect(statuses[0]).toBeLessThan(300);
      expect(statuses[1]).toBe(409);
      const loser = x.status === 409 ? x : y;
      expect(loser.body.code).toBe('CREATE_IN_PROGRESS');
      expect(loser.body.attempt).toBeUndefined();
      expect(await vmRows({ name: 'race' })).toHaveLength(1);
      expect(b.provisioner.calls).toBe(1);
    });

    it('a TIMEOUT keeps the reservation (408): row marked create-timeout, nothing compensated, replay says in progress, status timed-out', async () => {
      liveOn();
      const id = uuid();
      b.provisioner.fail = { key: 'vm', at: 'write', as: 'timeout' };
      await create(LIVE_BODY(acct.id, 'slowvm', { requestId: id })).expect(408);
      const row = (await vmRows({ name: 'slowvm' }))[0];
      expect(row).toMatchObject({ powerState: 'create-timeout', azureId: expect.stringMatching(/^pending:/) });
      expect(b.azure.has(vmArm('slowvm'))).toBe(true); // nothing was deleted blind: the LRO may still land
      expect((await create(LIVE_BODY(acct.id, 'slowvm', { requestId: id })).expect(409)).body.code).toBe('CREATE_IN_PROGRESS');
      expect((await status(id).expect(200)).body.state).toBe('timed-out');
      expect(await tombstones()).toHaveLength(0);
    });

    it('rejected AFTER the reservation and BEFORE the first Azure write → failed-safely: row gone, tombstone carries the error, replay says so, a NEW id works', async () => {
      liveOn();
      const id = uuid();
      b.provisioner.fail = { key: 'nsg', at: 'intent', as: 'preflight' };
      const r = await create(LIVE_BODY(acct.id, 'pre-reject', { requestId: id })).expect(400);
      expect(r.body.attempt).toBeUndefined(); // the reservation existed: the client learns the outcome from the status
      expect(await vmRows({ name: 'pre-reject' })).toHaveLength(0);
      expect(await tombstones({ requestId: id })).toMatchObject([{ state: 'failed-safely', error: { status: 400 } }]);
      expect((await status(id).expect(200)).body).toMatchObject({ state: 'failed-safely', boxId: null });
      const calls = b.provisioner.calls;
      const replay = await create(LIVE_BODY(acct.id, 'pre-reject', { requestId: id })).expect(400);
      expect(replay.body).toMatchObject({ code: 'CREATE_FAILED_SAFELY', state: 'failed-safely' });
      expect(b.provisioner.calls).toBe(calls); // the replay created nothing
      // the corrected submit uses a NEW id and succeeds — the name and the cap slot are free again
      b.provisioner.fail = null;
      await create(LIVE_BODY(acct.id, 'pre-reject', { requestId: uuid() })).expect(201);
      expect(await vmRows({ name: 'pre-reject' })).toHaveLength(1);
    });
  });

  // ── crash / failure injection at every checkpoint of every resource ────────────────────────────────────────────────
  describe('a failure injected at every checkpoint of every resource (AC6, AC13, AC14)', () => {
    const cases: Array<[Fail['key'], Fail['at']]> = [];
    for (const key of ORDER.filter((k) => k !== 'data-disk')) for (const at of ['intent', 'write', 'verify'] as const) cases.push([key, at]);

    it.each(cases)('%s / %s', async (key, at) => {
      if (!b.mongoOn) return;
      liveOn();
      const id = uuid();
      const name = `inj-${key}-${at}`;
      b.provisioner.fail = { key, at };
      await create(LIVE_BODY(acct.id, name, { requestId: id })).expect((r) => { if (r.status < 400) throw new Error(`expected a failure, got ${r.status}`); });
      if (at === 'intent') {
        // the intent was journaled but the write never happened: no operation, no read can prove it absent → UNRESOLVED, by id
        const row = (await vmRows({ name }))[0];
        expect(row.createState).toBe('compensation-unresolved');
        expect(row.createLeftovers).toEqual([expect.objectContaining({ kind: key, status: 'unknown' })]);
        expect((await status(id).expect(200)).body).toMatchObject({ state: 'compensation-unresolved', boxId: null, leftovers: [{ kind: key }] });
        const replay = await create(LIVE_BODY(acct.id, name, { requestId: id })).expect(409);
        expect(replay.body).toMatchObject({ code: 'CREATE_UNRESOLVED', leftovers: [{ kind: key }] });
        expect(await tombstones({ requestId: id })).toHaveLength(0);
        // the cap slot is NOT freed on a guess: the row (an unresolved attempt) stays
        expect(await vmRows({ name })).toHaveLength(1);
      } else {
        // the write happened and the provisioner's own awaited delete removed it: every intended resource is PROVEN removed
        expect(await vmRows({ name })).toHaveLength(0);
        expect(await tombstones({ requestId: id })).toMatchObject([{ state: 'failed-safely' }]);
        expect((await status(id).expect(200)).body.state).toBe('failed-safely');
      }
      // whatever the failed attempt created was removed by its own awaited deletes: nothing of this box is left in Azure
      expect(leftInAzure(name)).toEqual([]);
    });
  });

  it('a compensation delete that FAILED leaves the resource, and it is listed by its exact id (AC13)', async () => {
    liveOn();
    const id = uuid();
    b.provisioner.fail = { key: 'vm', at: 'verify' };
    b.provisioner.stuckOnCompensate.add('nic');
    await create(LIVE_BODY(acct.id, 'stuck-nic', { requestId: id })).expect((r) => { if (r.status < 400) throw new Error('expected failure'); });
    const nicId = `/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/rg-test/providers/Microsoft.Network/networkInterfaces/stuck-nic-nic`;
    expect(b.azure.has(nicId)).toBe(true);
    const st = (await status(id).expect(200)).body;
    expect(st.state).toBe('compensation-unresolved');
    expect(st.leftovers).toEqual([expect.objectContaining({ kind: 'nic', id: nicId, name: 'stuck-nic-nic', status: 'failed' })]); // present → "failed", not "unknown"
  });

  it('an unreadable Azure keeps the attempt unresolved with the leftover "unknown" — never failed-safely on a read that did not happen', async () => {
    liveOn();
    const id = uuid();
    b.provisioner.fail = { key: 'vm', at: 'write' };
    // the fake provisioner compensates normally; make every read the evidence makes fail
    const real = { vm: b.azure.readVm, nic: b.azure.readNic, res: b.azure.readResource };
    b.azure.readVm = async () => { throw new Error('azure unreachable'); };
    b.azure.readNic = async () => { throw new Error('azure unreachable'); };
    b.azure.readResource = async () => { throw new Error('azure unreachable'); };
    try {
      await create(LIVE_BODY(acct.id, 'unreadable', { requestId: id })).expect((r) => { if (r.status < 400) throw new Error('expected failure'); });
    } finally { b.azure.readVm = real.vm; b.azure.readNic = real.nic; b.azure.readResource = real.res; }
    const st = (await status(id).expect(200)).body;
    expect(st.state).toBe('compensation-unresolved');
    expect(st.leftovers.every((l: { status: string }) => l.status === 'unknown')).toBe(true);
  });

  // ── success ────────────────────────────────────────────────────────────────────────────────────────────────────────
  describe('a live create that reads every resource back', () => {
    it('is complete: no createState, the OS disk and VM identity are verified, status succeeded', async () => {
      liveOn();
      const id = uuid();
      const r = await create(LIVE_BODY(acct.id, 'live-ok', { requestId: id, dataDiskGb: 64 })).expect(201);
      expect(r.body.createState).toBeUndefined();
      const row = (await vmRows({ _id: r.body.id }))[0];
      expect(row.createProgress.verified.map((v: { key: string }) => v.key).sort()).toEqual(['data-disk', 'nic', 'nsg', 'os-disk', 'public-ip', 'vm']);
      expect(row.createProgress.intended.map((v: { key: string }) => v.key).sort()).toEqual(['data-disk', 'nic', 'nsg', 'os-disk', 'public-ip', 'vm']);
      expect((await status(id).expect(200)).body.state).toBe('succeeded');
    });

    it('a new data disk the VM read-back does not show → the box is usable but landed-incomplete; replay 409 CREATE_LANDED_INCOMPLETE', async () => {
      liveOn();
      const id = uuid();
      // the fake lands the VM and the disk step, but the disk is never verified: simulate by failing the verify journal entry
      const real = b.provisioner.provision.bind(b.provisioner);
      b.provisioner.provision = (async (...args: Parameters<typeof real>) => {
        const port = args[5];
        if (port) args[5] = { ...port, verified: async (k, i) => { if (k !== 'data-disk') await port.verified(k, i); } };
        return real(...args);
      }) as typeof real;
      try {
        const r = await create(LIVE_BODY(acct.id, 'incomplete', { requestId: id, dataDiskGb: 64 })).expect(201);
        expect(r.body).toMatchObject({ createState: 'landed-incomplete', createLeftovers: [expect.objectContaining({ kind: 'data-disk' })] });
        const replay = await create(LIVE_BODY(acct.id, 'incomplete', { requestId: id, dataDiskGb: 64 })).expect(409);
        expect(replay.body).toMatchObject({ code: 'CREATE_LANDED_INCOMPLETE', boxId: r.body.id });
        expect((await status(id).expect(200)).body).toMatchObject({ state: 'landed-incomplete', boxId: r.body.id });
        // the box is usable: it is listed, with the state, for the Boxes page
        const list = (await ada.agent.get('/api/mt/vms').expect(200)).body as Array<{ name: string; createState?: string; createLeftovers?: unknown[] }>;
        expect(list.find((v) => v.name === 'incomplete')).toMatchObject({ createState: 'landed-incomplete', createLeftovers: [expect.anything()] });
      } finally { b.provisioner.provision = real; }
    });
  });

  // ── a kept disk: the hold and the single-use reference through the real attach (AC12, AC15 ix/x) ────────────────────
  describe('a start from a template that points at a kept disk', () => {
    const keptId = () => diskArm('kept-1');
    const putKept = (over: Record<string, unknown> = {}) => b.azure.put({ kind: 'disk', id: keptId(), inv: keptDiskInv('kept-1', acct.nonce, over as never) });
    const start = (tpl: { _id: string; versionId: string }, name: string, extra: Record<string, unknown> = {}) =>
      create(LIVE_BODY(acct.id, name, { requestId: uuid(), existingDataDiskId: keptId(), fromTemplate: { templateId: tpl._id, versionId: tpl.versionId }, ...extra }));
    const refOf = async (tpl: { _id: string }) => ((await rows(b, ada.orgId, 'box_templates', { _id: tpl._id }))[0] as unknown as Doc).reference;

    beforeEach(() => { liveOn(); putKept(); });

    it('success: the disk is attached, the reference goes available → reserved → CONSUMED by that box, the hold is released, the use is audited', async () => {
      const tpl = await seedTemplate({ withKept: true });
      const r = await start(tpl, 'kept-start').expect(201);
      expect(r.body.createState).toBeUndefined();
      expect(await refOf(tpl)).toEqual({ kind: 'kept', state: 'consumed', consumedBy: r.body.id });
      expect(await holds()).toHaveLength(0);
      expect((b.azure.get(keptId())!.inv as { attachedTo: string }).attachedTo).toBe(vmArm('kept-start'));
      const row = (await vmRows({ _id: r.body.id }))[0];
      expect(row.createProgress.verified.map((v: { key: string }) => v.key)).toContain('data-disk');
      expect(row.createProgress.intended.map((v: { key: string }) => v.key)).not.toContain('data-disk'); // a kept disk is never "intended"
      expect(await rows(b, ada.orgId, 'audit', { action: 'box-template-used' })).toHaveLength(1);
      expect(b.provisioner.calls).toBe(1);
    });

    it('single use: a SECOND start of the same template is refused 409 TEMPLATE_REFERENCE_CONSUMED before any hold, row or spend', async () => {
      const tpl = await seedTemplate({ withKept: true });
      await start(tpl, 'first-start').expect(201);
      // while the disk is still attached to the first box, the ordinary kept-disk check already refuses it (400, before the template)
      const attached = await start(tpl, 'second-start').expect(400);
      expect(attached.body.attempt).toBe('none');
      // the first box is deleted and its disk is kept again: now only the SINGLE-USE reference stands between the template and a reuse
      putKept();
      b.azure.remove(vmArm('first-start'));
      await b.store.for(ada.orgId).collection('vms').deleteMany({ name: 'first-start' });
      const calls = b.provisioner.calls;
      const r = await start(tpl, 'second-start').expect(409);
      expect(r.body).toMatchObject({ code: 'TEMPLATE_REFERENCE_CONSUMED', attempt: 'none' });
      expect(await holds()).toHaveLength(0);
      expect(await vmRows()).toHaveLength(0);
      expect(b.provisioner.calls).toBe(calls);
    });

    it('AC15 (ix): consume → the disk is kept again → a direct call WITH fromTemplate is 409; the ordinary kept-disk path WITHOUT it is allowed', async () => {
      const tpl = await seedTemplate({ withKept: true });
      const first = await start(tpl, 'ix-first').expect(201);
      // the box is deleted and its disk kept again (the same disk instance)
      putKept();
      b.azure.remove(vmArm('ix-first'));
      await b.store.for(ada.orgId).collection('vms').deleteMany({ name: 'ix-first' });
      const refused = await start(tpl, 'ix-second').expect(409);
      expect(refused.body.code).toBe('TEMPLATE_REFERENCE_CONSUMED');
      const ordinary = await create(LIVE_BODY(acct.id, 'ix-ordinary', { requestId: uuid(), existingDataDiskId: keptId() })).expect(201);
      expect(ordinary.body.id).not.toBe(first.body.id);
      expect(await holds()).toHaveLength(0); // the ordinary create held the disk and released it on its verified attach
      expect(await refOf(tpl)).toMatchObject({ state: 'consumed', consumedBy: first.body.id }); // consumption lives on the TEMPLATE
    });

    it('AC4: the disk was REPLACED between prefill and POST → 409 DISK_REPLACED: no hold, no row, no spend, the reference untouched', async () => {
      const tpl = await seedTemplate({ withKept: true });
      putKept({ instanceId: 'a-different-disk-at-the-same-address' });
      const r = await start(tpl, 'replaced').expect(409);
      expect(r.body).toMatchObject({ code: 'DISK_REPLACED', attempt: 'none' });
      expect(await holds()).toHaveLength(0);
      expect(await vmRows()).toHaveLength(0);
      expect(b.provisioner.calls).toBe(0);
      expect(await refOf(tpl)).toEqual({ kind: 'kept', state: 'available' });
    });

    it('AC12: a disk another operation HOLDS → 409 DISK_HELD with the purpose, attempt:none, nothing reserved, the reference still available', async () => {
      const tpl = await seedTemplate({ withKept: true });
      await b.store.ensureProvisioned(ada.orgId);
      await b.store.for(ada.orgId).collection('kept_disk_holds').insertOne({
        _id: 'h-attach', orgId: ada.orgId, diskIdLower: keptId().toLowerCase(), instanceId: 'uid-kept-1', accountId: acct.id, holder: 'disk-attach:x', purpose: 'attach',
        targetVm: vmArm('other'), templateRef: null, since: new Date(), expiresAt: new Date(Date.now() + 600_000), generation: 0, submittedAt: new Date(), lastRequest: null, operations: [], doNotReuse: false,
      } as never);
      const r = await start(tpl, 'held').expect(409);
      expect(r.body).toMatchObject({ code: 'DISK_HELD', purpose: 'attach', attempt: 'none' });
      expect(await vmRows()).toHaveLength(0);
      expect(await refOf(tpl)).toEqual({ kind: 'kept', state: 'available' });
      expect(await holds()).toHaveLength(1); // the other operation's hold is untouched
    });

    it('a failure PROVEN by evidence returns everything: reference back to available, hold released, tombstone failed-safely; a fresh start then works', async () => {
      const tpl = await seedTemplate({ withKept: true });
      const id = uuid();
      b.provisioner.fail = { key: 'vm', at: 'write' };
      await create(LIVE_BODY(acct.id, 'proven-fail', { requestId: id, existingDataDiskId: keptId(), fromTemplate: { templateId: tpl._id, versionId: tpl.versionId } })).expect((res) => { if (res.status < 400) throw new Error('expected failure'); });
      expect(await refOf(tpl)).toEqual({ kind: 'kept', state: 'available' });
      expect(await holds()).toHaveLength(0);
      expect(await tombstones({ requestId: id })).toMatchObject([{ state: 'failed-safely' }]);
      b.provisioner.fail = null;
      const ok = await start(tpl, 'after-fail').expect(201);
      expect(await refOf(tpl)).toMatchObject({ state: 'consumed', consumedBy: ok.body.id });
    });

    it('a failure NOT proven keeps the hold and leaves the reference RESERVED — so two starts can never both pass (AC15 x)', async () => {
      const tpl = await seedTemplate({ withKept: true });
      b.provisioner.fail = { key: 'vm', at: 'intent' };
      await start(tpl, 'unproven').expect((res) => { if (res.status < 400) throw new Error('expected failure'); });
      const ref = await refOf(tpl);
      expect(ref).toMatchObject({ kind: 'kept', state: 'reserved', holdId: expect.any(String) });
      const held = await holds();
      expect(held).toHaveLength(1);
      expect(held[0]).toMatchObject({ _id: ref.holdId, purpose: 'create', submittedAt: expect.any(Date), templateRef: { templateId: tpl._id } });
      b.provisioner.fail = null;
      const second = await start(tpl, 'unproven-2').expect(409);
      expect(second.body).toMatchObject({ code: 'TEMPLATE_REFERENCE_CONSUMED', attempt: 'none' });
    });

    it('a TIMEOUT keeps the hold and the reference RESERVED; a second start is refused while it is unresolved', async () => {
      const tpl = await seedTemplate({ withKept: true });
      b.provisioner.fail = { key: 'vm', at: 'write', as: 'timeout' };
      await start(tpl, 'timed-out').expect(408);
      expect(await refOf(tpl)).toMatchObject({ state: 'reserved' });
      expect(await holds()).toHaveLength(1);
      b.provisioner.fail = null;
      expect((await start(tpl, 'timed-out-2').expect(409)).body.code).toBe('TEMPLATE_REFERENCE_CONSUMED');
    });

    it('the disk lands but its read-back does not show it → landed-incomplete: usable box, reference stays RESERVED, hold KEPT until a read settles it (R4-01)', async () => {
      const tpl = await seedTemplate({ withKept: true });
      b.provisioner.fail = { key: 'data-disk', at: 'verify' };
      const r = await start(tpl, 'kept-incomplete').expect(201);
      expect(r.body).toMatchObject({ createState: 'landed-incomplete', createLeftovers: [expect.objectContaining({ kind: 'data-disk' })] });
      expect(await refOf(tpl)).toMatchObject({ state: 'reserved' });
      expect(await holds()).toHaveLength(1);
    });

    it('TWO starts at once: exactly one wins the disk (the hold and the reference flip are ONE compare-and-set)', async () => {
      const tpl = await seedTemplate({ withKept: true });
      b.provisioner.block = new Promise<void>((r) => setTimeout(r, 300));
      const [x, y] = await Promise.all([start(tpl, 'twin-a'), start(tpl, 'twin-b')]);
      expect([x.status, y.status].sort()).toEqual([201, 409]);
      const loser = x.status === 409 ? x : y;
      expect(['TEMPLATE_REFERENCE_CONSUMED', 'DISK_HELD']).toContain(loser.body.code);
      expect(loser.body.attempt).toBe('none');
      expect(b.provisioner.calls).toBe(1);
      expect(await vmRows()).toHaveLength(1);
    });

    it('a template with NO kept disk never touches holds or the reference (a new empty disk)', async () => {
      const tpl = await seedTemplate({ withKept: false });
      await create(LIVE_BODY(acct.id, 'no-kept', { requestId: uuid(), dataDiskGb: 64, fromTemplate: { templateId: tpl._id, versionId: tpl.versionId } })).expect(201);
      expect(await holds()).toHaveLength(0);
      expect(await refOf(tpl)).toBeNull();
    });
  });

  // ── helpers over the real stores ───────────────────────────────────────────────────────────────────────────────────
  async function seedTemplate(o: { withKept: boolean; state?: 'available' | 'reserved' | 'consumed' | 'gone'; instanceId?: string; diskName?: string; accountId?: string }): Promise<BoxTemplateDoc> {
    await b.store.ensureProvisioned(ada.orgId);
    const id = 'tpl' + Math.random().toString(16).slice(2, 14).padEnd(24, '0');
    const known = <T>(value: T) => ({ kind: 'known' as const, value });
    const diskName = o.diskName ?? 'kept-1';
    const doc = {
      _id: id, orgId: ada.orgId, id, versionId: 'tv' + Math.random().toString(16).slice(2, 14).padEnd(24, '0'), name: `t-${id.slice(3, 11)}`, nameLower: `t-${id.slice(3, 11)}`,
      requestId: uuid(), payloadHash: 'h', createdAt: new Date().toISOString(), createdBy: { userId: ada.userId, label: 'ada' },
      source: { boxId: 'v-src', boxName: 'old-box', kind: 'real', azureId: vmArm('old-box'), vmId: 'old-guid', deleteOperationIds: [] },
      settings: {
        accountId: known(o.accountId ?? acct.id), region: known('eastus'), size: known('Standard_D2as_v5'), priority: known('spot'), maxPrice: known(-1), project: known(null),
        osDiskGb: known(64), publicIp: known(true),
        dataDisk: o.withKept ? known({ kind: 'kept', diskId: diskArm(diskName).toLowerCase(), instanceId: o.instanceId ?? `uid-${diskName}`, sizeGb: 64, sku: 'Premium_LRS' }) : known({ kind: 'none' }),
        sshKey: known({ kind: 'none' }), schedule: known(null),
      },
      os: { image: 'ubuntu-22.04', version: 'latest-at-create' },
      reference: o.withKept ? { kind: 'kept', state: o.state ?? 'available' } : null,
    } as unknown as BoxTemplateDoc;
    await b.store.for(ada.orgId).collection('box_templates').insertOne(doc as never);
    return doc;
  }
  /** Which of the box's resources still exist in the fake Azure. */
  function leftInAzure(name: string): string[] {
    const ids = [
      `/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/rg-test/providers/Microsoft.Network/networkSecurityGroups/${name}-nsg`,
      `/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/rg-test/providers/Microsoft.Network/networkInterfaces/${name}-nic`,
      `/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/rg-test/providers/Microsoft.Network/publicIPAddresses/${name}-ip`,
      diskArm(`${name}-osdisk`), vmArm(name),
    ];
    return ids.filter((i) => b.azure.has(i));
  }
});
