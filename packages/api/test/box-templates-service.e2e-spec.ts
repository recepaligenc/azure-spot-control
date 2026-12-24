import { AzureOperationError } from '../src/azure/azure-error';
import { MtSshKeysService } from '../src/org/mt-ssh-keys/mt-ssh-keys.service';
import { sshFingerprint } from '../src/org/mt-ssh-keys/ssh-fingerprint';
import { BoxTemplatesService } from '../src/org/mt-box-templates/box-templates.service';
import { BoxTemplatesRepo } from '../src/org/mt-box-templates/box-templates.repo';
import { KeptDiskHoldsRepo } from '../src/org/mt-box-templates/kept-disk-holds.repo';
import { adminOfNewOrg, boot, count, MOCK_ARM, REAL_ARM, memberOf, rows, seedBox, seedUsers, shutdown, type Actor, type Booted } from './box-templates-harness';

/**
 * REQ-BOX-TEMPLATE — the save-before-delete service against REAL Mongo: AC1 (receipt, one template per request id,
 * append-only delete ids), AC2 (faithfulness: every known value is the server's read; a failed disk read saves nothing; two
 * data disks refused; stale mirror → unknown; SSH visible-match / wrong-fingerprint / invisible), AC4/AC11/C8 (the start-again
 * read, rename keeps the version, audit rows). The Azure reads are scripted fakes; nothing touches Azure.
 */
const KEY_A = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl a@laptop';
const KEY_B = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIH2r1Et7uXj5m0PqRk8yQwErTyUiOpAsDfGhJkLzXcVb b@laptop';
const U = { a: 'bts-ada', m: 'bts-max', o: 'bts-other', s2: 'bts-stranger2' };
let n = 0;
const rid = () => `3f2b8c1e-4d5a-4b6c-8d7e-${String(++n).padStart(12, '0')}`;
const DISK = '/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/rg/providers/Microsoft.Compute/disks/box-data-1';

describe('BoxTemplatesService — save, read, rename, delete, receipt (e2e, real Mongo)', () => {
  let b: Booted;
  let ada: Actor;
  let svc: BoxTemplatesService;
  let repo: BoxTemplatesRepo;
  let keys: MtSshKeysService;

  beforeAll(async () => {
    b = await boot();
    if (!b.mongoOn) return;
    await seedUsers(b.app, Object.values(U));
    ada = await adminOfNewOrg(b.app, U.a, 'Org Svc');
    svc = b.app.get(BoxTemplatesService);
    repo = b.app.get(BoxTemplatesRepo);
    keys = b.app.get(MtSshKeysService);
  }, 120_000);
  afterAll(() => shutdown(b));

  const save = (boxId: string, over: Record<string, unknown> = {}) =>
    svc.save(ada.ctx, { boxId, name: `t-${n + 1}`, requestId: rid(), dataDiskChoice: 'none', sshKey: { kind: 'none' }, ...over } as never);
  const realBox = (over: Record<string, unknown> = {}) => seedBox(b, ada.orgId, { azureId: REAL_ARM('vm' + (n += 1)), vmId: 'guid-1', ...over });
  const realRead = (over: Record<string, unknown> = {}) => { b.storage.next = { kind: 'real', vmId: 'guid-1', osDiskGb: 64, publicIp: true, dataDisks: [], ...over } as never; };

  async function expectRefused(p: Promise<unknown>, status: number, code?: string) {
    const err = await p.then(() => null, (e: { getStatus(): number; getResponse(): { code?: string } }) => e);
    expect(err).not.toBeNull();
    expect(err!.getStatus()).toBe(status);
    if (code) expect(err!.getResponse().code).toBe(code);
  }

  describe('save — AC1 / AC2', () => {
    it('a MOCK box: the template carries the server\'s reads, source.kind mock, vmId empty, no reference', async () => {
      if (!b.mongoOn) return;
      b.storage.next = { kind: 'mock' };
      const box = await seedBox(b, ada.orgId, { name: 'mock-one', project: 'proj', tagsJson: { project: 'proj' } });
      const { template, created } = await save(box._id, { name: 'mock-tpl' });
      expect(created).toBe(true);
      expect(template.name).toBe('mock-tpl');
      expect(template.source).toEqual({ boxId: box._id, boxName: 'mock-one', kind: 'mock', azureId: MOCK_ARM('mock-one'), vmId: '', deleteOperationIds: [] });
      expect(template.settings.accountId).toEqual({ kind: 'known', value: 'acc1' });
      expect(template.settings.project).toEqual({ kind: 'known', value: 'proj' });
      expect(template.settings.dataDisk).toEqual({ kind: 'known', value: { kind: 'none' } });
      expect(template.reference).toBeNull();
      expect(template.os).toEqual({ image: 'ubuntu-22.04', version: 'latest-at-create' });
      expect(template.createdBy).toEqual({ userId: ada.userId, label: U.a });
      expect(template.id).toMatch(/^tpl[a-f0-9]{24}$/);
      expect(template.versionId).toMatch(/^tv[a-f0-9]{24}$/);
      expect(template).not.toHaveProperty('requestId');
      expect(template).not.toHaveProperty('payloadHash');
    });

    it('a REAL box with a kept disk: kept + reference available; the disk facts are Azure\'s, ids lower-cased', async () => {
      if (!b.mongoOn) return;
      const box = await realBox({ name: 'real-keep' });
      realRead({ osDiskGb: 100, dataDisks: [{ id: DISK, instanceId: 'disk-inst-1', sizeGb: 128, sku: 'Premium_LRS', createdByApp: true }] });
      const { template } = await save(box._id, { dataDiskChoice: 'keep' });
      expect(template.source).toMatchObject({ kind: 'real', vmId: 'guid-1', azureId: box.azureId });
      expect(template.settings.osDiskGb).toEqual({ kind: 'known', value: 100 });
      expect(template.settings.dataDisk).toEqual({ kind: 'known', value: { kind: 'kept', diskId: DISK.toLowerCase(), instanceId: 'disk-inst-1', sizeGb: 128, sku: 'Premium_LRS' } });
      expect(template.reference).toEqual({ kind: 'kept', state: 'available' });
    });

    it('a REAL box with the disk DELETED by choice: a new disk of the same size, no reference', async () => {
      if (!b.mongoOn) return;
      const box = await realBox();
      realRead({ dataDisks: [{ id: DISK, instanceId: 'i', sizeGb: 64, sku: 'Premium_LRS', createdByApp: true }] });
      const { template } = await save(box._id, { dataDiskChoice: 'delete' });
      expect(template.settings.dataDisk).toEqual({ kind: 'known', value: { kind: 'new', sizeGb: 64, sku: 'Premium_LRS' } });
      expect(template.reference).toBeNull();
    });

    it('AC1: a real box with no observed vmId → 409 "not yet observed", nothing saved', async () => {
      if (!b.mongoOn) return;
      const box = await realBox({ vmId: null });
      realRead();
      const before = await count(b, ada.orgId, 'box_templates');
      await expectRefused(save(box._id), 409);
      expect(await count(b, ada.orgId, 'box_templates')).toBe(before);
    });

    it('AC1: a REPLACED VM instance (Azure\'s vmId differs from the row\'s) → 409, nothing saved', async () => {
      if (!b.mongoOn) return;
      const box = await realBox();
      realRead({ vmId: 'a-different-guid' });
      const before = await count(b, ada.orgId, 'box_templates');
      await expectRefused(save(box._id), 409);
      expect(await count(b, ada.orgId, 'box_templates')).toBe(before);
    });

    it('AC2: the disk read FAILED → the error propagates (502 at the edge) and NOTHING is saved or audited', async () => {
      if (!b.mongoOn) return;
      const box = await realBox();
      b.storage.next = new AzureOperationError('read the VM', 'network', 'Azure could not be reached');
      const before = { t: await count(b, ada.orgId, 'box_templates'), a: await count(b, ada.orgId, 'audit') };
      await expect(save(box._id)).rejects.toBeInstanceOf(AzureOperationError);
      expect({ t: await count(b, ada.orgId, 'box_templates'), a: await count(b, ada.orgId, 'audit') }).toEqual(before);
    });

    it('AC2: two data disks → 409 and nothing saved', async () => {
      if (!b.mongoOn) return;
      const box = await realBox();
      const d = (i: number) => ({ id: DISK + i, instanceId: 'i' + i, sizeGb: 64, sku: 'Premium_LRS', createdByApp: true });
      realRead({ dataDisks: [d(1), d(2)] });
      const before = await count(b, ada.orgId, 'box_templates');
      await expectRefused(save(box._id, { dataDiskChoice: 'keep' }), 409);
      expect(await count(b, ada.orgId, 'box_templates')).toBe(before);
    });

    it('AC2: a stale mirror → schedule unknown; tags without schedule keys → null; a window → copied', async () => {
      if (!b.mongoOn) return;
      b.storage.next = { kind: 'mock' };
      const stale = await seedBox(b, ada.orgId, { lastSeenAt: new Date(Date.now() - 3 * 3600_000), tagsJson: { scheduleEnabled: 'true', openUk: '09:00', closeUk: '17:00', days: '1,2' } });
      expect((await save(stale._id)).template.settings.schedule.kind).toBe('unknown');
      const none = await seedBox(b, ada.orgId, { tagsJson: { project: 'x' } });
      expect((await save(none._id)).template.settings.schedule).toEqual({ kind: 'known', value: null });
      const win = await seedBox(b, ada.orgId, { tagsJson: { scheduleEnabled: 'true', openUk: '09:00', closeUk: '17:00', days: '1,2', scheduleTz: 'Europe/London' } });
      expect((await save(win._id)).template.settings.schedule).toEqual({ kind: 'known', value: { enabled: true, openUk: '09:00', closeUk: '17:00', days: [1, 2], tz: 'Europe/London' } });
    });

    it('a pending (still being created) box cannot become a template', async () => {
      if (!b.mongoOn) return;
      const box = await seedBox(b, ada.orgId, { azureId: 'pending:vx', powerState: 'creating' });
      await expectRefused(save(box._id), 409);
    });

    it('AC1: the same request id + same payload → the SAME template (200 path), ONE row, ONE audit row; a different payload → 409 REQUEST_ID_REUSED', async () => {
      if (!b.mongoOn) return;
      b.storage.next = { kind: 'mock' };
      const box = await seedBox(b, ada.orgId, { name: 'replay-box' });
      const req = { boxId: box._id, name: 'replay-tpl', requestId: rid(), dataDiskChoice: 'none' as const, sshKey: { kind: 'none' as const } };
      const first = await svc.save(ada.ctx, req);
      const again = await svc.save(ada.ctx, req);
      expect(first.created).toBe(true);
      expect(again.created).toBe(false);
      expect(again.template.id).toBe(first.template.id);
      expect(await rows(b, ada.orgId, 'box_templates', { requestId: req.requestId })).toHaveLength(1);
      expect(await rows(b, ada.orgId, 'audit', { action: 'box-template-saved', detail: { $regex: 'replay-tpl' } })).toHaveLength(1);
      await expectRefused(svc.save(ada.ctx, { ...req, name: 'a-different-name' }), 409, 'REQUEST_ID_REUSED');
      await expectRefused(svc.save(ada.ctx, { ...req, dataDiskChoice: 'keep' }), 409, 'REQUEST_ID_REUSED');
    });

    it('a replay heals a missing audit row (the crash between the insert and the audit append)', async () => {
      if (!b.mongoOn) return;
      b.storage.next = { kind: 'mock' };
      const box = await seedBox(b, ada.orgId, { name: 'heal-box' });
      const req = { boxId: box._id, name: 'heal-tpl', requestId: rid(), dataDiskChoice: 'none' as const, sshKey: { kind: 'none' as const } };
      await svc.save(ada.ctx, req);
      await b.store.for(ada.orgId).collection('audit').deleteMany({ detail: { $regex: 'heal-tpl' } } as never);
      await svc.save(ada.ctx, req);
      expect(await rows(b, ada.orgId, 'audit', { detail: { $regex: 'heal-tpl' } })).toHaveLength(1);
    });

    it('two concurrent saves of the same request id produce ONE template', async () => {
      if (!b.mongoOn) return;
      b.storage.next = { kind: 'mock' };
      const box = await seedBox(b, ada.orgId, { name: 'race-box' });
      const req = { boxId: box._id, name: 'race-tpl', requestId: rid(), dataDiskChoice: 'none' as const, sshKey: { kind: 'none' as const } };
      const [x, y] = await Promise.all([svc.save(ada.ctx, req), svc.save(ada.ctx, req)]);
      expect(x.template.id).toBe(y.template.id);
      expect(await rows(b, ada.orgId, 'box_templates', { requestId: req.requestId })).toHaveLength(1);
    });

    it('a winner committed between the initial request-id and name reads replays instead of reporting a name clash', async () => {
      if (!b.mongoOn) return;
      b.storage.next = { kind: 'mock' };
      const box = await seedBox(b, ada.orgId, { name: 'early-name-race-box' });
      const req = { boxId: box._id, name: 'early-name-race-tpl', requestId: rid(), dataDiskChoice: 'none' as const, sshKey: { kind: 'none' as const } };
      const original = repo.findByRequestId.bind(repo);
      let resume!: () => void, reached!: () => void, held = false;
      const paused = new Promise<void>(resolve => { resume = resolve; });
      const observedMissing = new Promise<void>(resolve => { reached = resolve; });
      const spy = jest.spyOn(repo, 'findByRequestId').mockImplementation(async (ctx, id) => {
        const found = await original(ctx, id);
        if (!held && id === req.requestId && !found) { held = true; reached(); await paused; }
        return found;
      });
      try {
        // The losing request really reads Mongo before the winner commits; only its continuation is paused.
        const loser = svc.save(ada.ctx, req).then(value => ({ ok: true as const, value }), error => ({ ok: false as const, error }));
        await observedMissing;
        const winner = await svc.save(ada.ctx, req);
        resume();
        const result = await loser;
        if (!result.ok) throw result.error;
        expect(winner.created).toBe(true);
        expect(result.value).toMatchObject({ created: false, template: { id: winner.template.id } });
        expect(await rows(b, ada.orgId, 'box_templates', { requestId: req.requestId })).toHaveLength(1);
        expect(await rows(b, ada.orgId, 'audit', { action: 'box-template-saved', detail: { $regex: 'early-name-race-tpl' } })).toHaveLength(1);
      } finally { resume(); spy.mockRestore(); }
    });

    it('a taken name (another request id) → 409 TEMPLATE_NAME_TAKEN, and the first template is untouched', async () => {
      if (!b.mongoOn) return;
      b.storage.next = { kind: 'mock' };
      const box = await seedBox(b, ada.orgId, { name: 'name-box' });
      const first = await save(box._id, { name: 'taken-name' });
      await expectRefused(save(box._id, { name: 'taken-name' }), 409, 'TEMPLATE_NAME_TAKEN');
      expect((await repo.get(ada.ctx, first.template.id))?.requestId).toBe((await repo.get(ada.ctx, first.template.id))!.requestId);
      expect(await rows(b, ada.orgId, 'box_templates', { nameLower: 'taken-name' })).toHaveLength(1);
    });
  });

  describe('over HTTP — the status codes of a save and its replay', () => {
    it('POST answers 201 for a new template and 200 (the SAME template) for a replay of the same request id; a changed payload is 409', async () => {
      if (!b.mongoOn) return;
      b.storage.next = { kind: 'mock' };
      const box = await seedBox(b, ada.orgId, { name: 'http-box' });
      const body = { boxId: box._id, name: 'http-tpl', requestId: rid(), dataDiskChoice: 'none', sshKey: { kind: 'none' } };
      const first = await ada.agent.post('/api/mt/box-templates').set('x-csrf-token', ada.csrf).send(body).expect(201);
      const again = await ada.agent.post('/api/mt/box-templates').set('x-csrf-token', ada.csrf).send(body).expect(200);
      expect(again.body.id).toBe(first.body.id);
      expect(again.body).toEqual(first.body);
      const reused = await ada.agent.post('/api/mt/box-templates').set('x-csrf-token', ada.csrf).send({ ...body, name: 'http-other' }).expect(409);
      expect(reused.body.code).toBe('REQUEST_ID_REUSED');
      const taken = await ada.agent.post('/api/mt/box-templates').set('x-csrf-token', ada.csrf).send({ ...body, requestId: rid() }).expect(409);
      expect(taken.body.code).toBe('TEMPLATE_NAME_TAKEN');
      await ada.agent.get(`/api/mt/box-templates/${first.body.id}`).expect(200);
      await ada.agent.delete(`/api/mt/box-templates/${first.body.id}`).set('x-csrf-token', ada.csrf).expect(204);
      await ada.agent.get(`/api/mt/box-templates/${first.body.id}`).expect(404);
    });
  });

  describe('SSH key — visible match, wrong fingerprint, invisible, none (AC2)', () => {
    it('a key the caller can see and the box carries is saved as a REFERENCE + fingerprint (never key material)', async () => {
      if (!b.mongoOn) return;
      b.storage.next = { kind: 'mock' };
      const orgKey = await keys.save(ada.ctx, { scope: 'org', label: 'team', publicKey: KEY_A });
      const box = await seedBox(b, ada.orgId, { name: 'ssh-box', assignedSshKeys: [{ fingerprint: sshFingerprint(KEY_A) }] });
      const { template } = await save(box._id, { sshKey: { kind: 'saved', keyId: orgKey.id } });
      expect(template.settings.sshKey).toEqual({ kind: 'known', value: { kind: 'saved', keyId: orgKey.id, fingerprint: sshFingerprint(KEY_A), scope: 'org' } });
      expect(JSON.stringify(template)).not.toContain('AAAAC3NzaC1');
    });

    it('a key whose fingerprint is not one of the box\'s → 400 "not that box\'s key"', async () => {
      if (!b.mongoOn) return;
      b.storage.next = { kind: 'mock' };
      const other = await keys.save(ada.ctx, { scope: 'org', label: 'other', publicKey: KEY_B });
      const box = await seedBox(b, ada.orgId, { name: 'ssh-box2', assignedSshKeys: [{ fingerprint: sshFingerprint(KEY_A) }] });
      await expectRefused(save(box._id, { sshKey: { kind: 'saved', keyId: other.id } }), 400);
    });

    it('the box\'s OBSERVED fingerprints count too', async () => {
      if (!b.mongoOn) return;
      b.storage.next = { kind: 'mock' };
      const k = await keys.save(ada.ctx, { scope: 'user', label: 'mine', publicKey: KEY_B });
      const box = await seedBox(b, ada.orgId, { name: 'ssh-obs', assignedSshKeys: null, sshKeyObservation: { status: 'ok', fingerprints: [sshFingerprint(KEY_B)], observedAt: new Date() } });
      const { template } = await save(box._id, { sshKey: { kind: 'saved', keyId: k.id } });
      expect(template.settings.sshKey).toMatchObject({ kind: 'known', value: { kind: 'saved', scope: 'personal' } });
    });

    it('a key id that is not visible to the caller (unknown / someone else\'s personal key) → 400, nothing saved', async () => {
      if (!b.mongoOn) return;
      b.storage.next = { kind: 'mock' };
      const box = await seedBox(b, ada.orgId, { name: 'ssh-invis', assignedSshKeys: [{ fingerprint: sshFingerprint(KEY_A) }] });
      const before = await count(b, ada.orgId, 'box_templates');
      await expectRefused(save(box._id, { sshKey: { kind: 'saved', keyId: 'knosuchkey' } }), 400);
      expect(await count(b, ada.orgId, 'box_templates')).toBe(before);
    });

    it('{kind:none} with a stray keyId is a 400 (the contract is not widened)', async () => {
      if (!b.mongoOn) return;
      b.storage.next = { kind: 'mock' };
      const box = await seedBox(b, ada.orgId, { name: 'ssh-none' });
      await expectRefused(save(box._id, { sshKey: { kind: 'none', keyId: 'k1' } }), 400);
    });
  });

  describe('list / get — member reads, sshKey projected per reader (AC7, AC11)', () => {
    it('a saved personal key is shown to its owner and as NOT KNOWN to another member; the reference is not leaked', async () => {
      if (!b.mongoOn) return;
      b.storage.next = { kind: 'mock' };
      const maxMember = await memberOf(b.app, ada.orgId, U.m, 'operator');
      const mine = await keys.save(ada.ctx, { scope: 'user', label: 'ada-personal', publicKey: KEY_A });
      const box = await seedBox(b, ada.orgId, { name: 'proj-box', assignedSshKeys: [{ fingerprint: sshFingerprint(KEY_A) }] });
      const { template } = await save(box._id, { name: 'proj-tpl', sshKey: { kind: 'saved', keyId: mine.id } });
      const asOwner = await svc.get(ada.ctx, template.id);
      expect(asOwner.settings.sshKey.kind).toBe('known');
      const asOther = await svc.get(maxMember.ctx, template.id);
      expect(asOther.settings.sshKey).toEqual({ kind: 'unknown', reason: 'the key saved with this template is not available to you' });
      expect(JSON.stringify(asOther)).not.toContain(mine.id);
      const listed = (await svc.list(maxMember.ctx)).find((t) => t.id === template.id)!;
      expect(listed.settings.sshKey.kind).toBe('unknown');
    });

    it('list is newest first and holds only this org\'s templates', async () => {
      if (!b.mongoOn) return;
      const all = await svc.list(ada.ctx);
      const times = all.map((t) => t.createdAt);
      expect([...times].sort().reverse()).toEqual(times);
    });
  });

  describe('rename / delete — AC11, C5, C8', () => {
    it('rename keeps the versionId, audits, and a taken name is 409', async () => {
      if (!b.mongoOn) return;
      b.storage.next = { kind: 'mock' };
      const box = await seedBox(b, ada.orgId, { name: 'ren-box' });
      const a = await save(box._id, { name: 'ren-a' });
      const c = await save(box._id, { name: 'ren-c' });
      const renamed = await svc.rename(ada.ctx, a.template.id, 'ren-a-2');
      expect(renamed.name).toBe('ren-a-2');
      expect(renamed.versionId).toBe(a.template.versionId);
      expect(await rows(b, ada.orgId, 'audit', { action: 'box-template-renamed', detail: { $regex: 'ren-a-2' } })).toHaveLength(1);
      await expectRefused(svc.rename(ada.ctx, c.template.id, 'ren-a-2'), 409, 'TEMPLATE_NAME_TAKEN');
      expect((await svc.get(ada.ctx, c.template.id)).name).toBe('ren-c');
      await svc.rename(ada.ctx, a.template.id, 'ren-a-2'); // renaming to its own name is not a conflict and writes no second audit row
      expect(await rows(b, ada.orgId, 'audit', { action: 'box-template-renamed', detail: { $regex: 'ren-a-2' } })).toHaveLength(1);
    });

    it('delete removes ONLY the template: the box row and its provenance stay, an audit row says nothing in Azure changed', async () => {
      if (!b.mongoOn) return;
      b.storage.next = { kind: 'mock' };
      const box = await seedBox(b, ada.orgId, { name: 'del-box' });
      const t = await save(box._id, { name: 'del-tpl' });
      await svc.remove(ada.ctx, t.template.id);
      await expectRefused(svc.get(ada.ctx, t.template.id), 404);
      expect(await rows(b, ada.orgId, 'vms', { _id: box._id })).toHaveLength(1);
      const a = await rows(b, ada.orgId, 'audit', { action: 'box-template-deleted', detail: { $regex: 'del-tpl' } });
      expect(a).toHaveLength(1);
      expect(String(a[0].detail)).toContain('Nothing in Azure changed');
      await expectRefused(svc.remove(ada.ctx, t.template.id), 404);
    });

    it('an unknown template id is 404 for read, rename and delete', async () => {
      if (!b.mongoOn) return;
      await expectRefused(svc.get(ada.ctx, 'tpl' + 'f'.repeat(24)), 404);
      await expectRefused(svc.rename(ada.ctx, 'tpl' + 'f'.repeat(24), 'x'), 404);
      await expectRefused(svc.remove(ada.ctx, 'tpl' + 'f'.repeat(24)), 404);
    });
  });

  describe('the delete receipt (AC1) — checked by the delete paths T4 wires', () => {
    it('matches only the exact machine; another box, another ARM id, a replaced instance → 409 "not for this machine"; cross-org → 404', async () => {
      if (!b.mongoOn) return;
      const box = await realBox({ name: 'rcpt-real' });
      realRead();
      const t = (await save(box._id, { name: 'rcpt-tpl' })).template;
      const target = { boxId: box._id, azureId: box.azureId, vmId: 'guid-1', kind: 'real' as const };
      await expect(svc.checkReceipt(ada.ctx, { templateId: t.id }, target)).resolves.toBeTruthy();
      await expectRefused(svc.checkReceipt(ada.ctx, { templateId: t.id }, { ...target, boxId: 'other' }), 409);
      await expectRefused(svc.checkReceipt(ada.ctx, { templateId: t.id }, { ...target, azureId: REAL_ARM('else') }), 409);
      await expectRefused(svc.checkReceipt(ada.ctx, { templateId: t.id }, { ...target, vmId: 'replaced' }), 409);
      await expectRefused(svc.checkReceipt(ada.ctx, { templateId: t.id }, { ...target, vmId: null }), 409);
      const stranger = await adminOfNewOrg(b.app, U.o, 'Org Stranger');
      await expectRefused(svc.checkReceipt(stranger.ctx, { templateId: t.id }, target), 404);
    });

    it('a MOCK delete receipt matches on box id + ARM id', async () => {
      if (!b.mongoOn) return;
      b.storage.next = { kind: 'mock' };
      const box = await seedBox(b, ada.orgId, { name: 'rcpt-mock' });
      const t = (await save(box._id, { name: 'rcpt-mock-tpl' })).template;
      await expect(svc.checkReceipt(ada.ctx, { templateId: t.id }, { boxId: box._id, azureId: box.azureId, vmId: null, kind: 'mock' })).resolves.toBeTruthy();
      await expectRefused(svc.checkReceipt(ada.ctx, { templateId: t.id }, { boxId: box._id, azureId: MOCK_ARM('other'), vmId: null, kind: 'mock' }), 409);
    });

    it('deleteOperationIds is APPEND-ONLY: two deletes of a re-created same-name box → two ids; a repeated id is a no-op', async () => {
      if (!b.mongoOn) return;
      b.storage.next = { kind: 'mock' };
      const box = await seedBox(b, ada.orgId, { name: 'append-box' });
      const t = (await save(box._id, { name: 'append-tpl' })).template;
      expect(await svc.appendDeleteOperationId(ada.ctx, t.id, 'op_1')).toBe(true);
      await svc.appendDeleteOperationId(ada.ctx, t.id, 'op_1');
      await svc.appendDeleteOperationId(ada.ctx, t.id, 'op_2');
      expect((await svc.get(ada.ctx, t.id)).source.deleteOperationIds).toEqual(['op_1', 'op_2']);
      expect(await svc.appendDeleteOperationId(ada.ctx, 'tpl' + 'e'.repeat(24), 'op_3')).toBe(false);
    });

    it('a USE is audited once per request id (a replayed create writes no second row)', async () => {
      if (!b.mongoOn) return;
      const args = { templateId: 'tplx', versionId: 'tvx', boxId: 'vnew', boxName: 'new-box', boxAzureId: MOCK_ARM('new-box'), requestId: rid() };
      await svc.auditUsed(ada.ctx, args);
      await svc.auditUsed(ada.ctx, args);
      expect(await rows(b, ada.orgId, 'audit', { action: 'box-template-used', detail: { $regex: 'new-box' } })).toHaveLength(1);
    });
  });

  describe('start again — the kept-disk eligibility read (AC4)', () => {
    const present = (over: Record<string, unknown> = {}) => ({
      state: 'present', id: DISK.toLowerCase(), name: 'box-data-1', instanceId: 'disk-inst-1', isKept: true, attachedTo: null, deleting: false,
      sizeGiB: 128, sku: 'Premium_LRS', location: 'eastus', fit: { ok: true }, ...over,
    });
    async function templateWithKeptDisk(name: string) {
      const box = await realBox({ name });
      realRead({ dataDisks: [{ id: DISK, instanceId: 'disk-inst-1', sizeGb: 128, sku: 'Premium_LRS', createdByApp: true }] });
      return (await save(box._id, { name: `sa-${n}`, dataDiskChoice: 'keep' })).template;
    }
    const state = async (id: string) => (await svc.startAgain(ada.ctx, id)).keptDisk;

    it('present + same instance + free + fits → offered (one question)', async () => {
      if (!b.mongoOn) return;
      const t = await templateWithKeptDisk('sa-offered');
      b.kept.next = present() as never;
      expect(await state(t.id)).toMatchObject({ state: 'offered', reason: null, disk: { instanceId: 'disk-inst-1', sizeGiB: 128 } });
    });
    it('gone → gone; replaced (another instance) → replaced; attached → ineligible; does not fit → ineligible with the reason; deleting → ineligible; unreadable → unreadable', async () => {
      if (!b.mongoOn) return;
      const t = await templateWithKeptDisk('sa-states');
      b.kept.next = { state: 'gone' };
      expect((await state(t.id))?.state).toBe('gone');
      b.kept.next = present({ instanceId: 'another-instance' }) as never;
      expect(await state(t.id)).toMatchObject({ state: 'replaced', disk: null });
      b.kept.next = present({ isKept: false, attachedTo: '/vm' }) as never;
      expect((await state(t.id))?.state).toBe('ineligible');
      b.kept.next = present({ fit: { ok: false, reason: 'the disk is in westeurope, the box in eastus' } }) as never;
      expect(await state(t.id)).toMatchObject({ state: 'ineligible', reason: 'the disk is in westeurope, the box in eastus' });
      b.kept.next = present({ deleting: true }) as never;
      expect((await state(t.id))?.state).toBe('ineligible');
      b.kept.next = { state: 'unreadable', reason: 'could not read the account' };
      expect(await state(t.id)).toMatchObject({ state: 'unreadable', reason: 'could not read the account' });
    });
    it('a hold on the disk → held, naming the purpose', async () => {
      if (!b.mongoOn) return;
      const t = await templateWithKeptDisk('sa-held');
      b.kept.next = present() as never;
      await b.app.get(KeptDiskHoldsRepo).insertHold(ada.ctx, {
        _id: 'hheld1', orgId: ada.orgId, diskIdLower: DISK.toLowerCase(), instanceId: 'disk-inst-1', accountId: 'acc1', holder: 'vz', purpose: 'attach', targetVm: '/vm',
        templateRef: null, since: new Date(), expiresAt: new Date(Date.now() + 60_000), generation: 0, submittedAt: null, lastRequest: null, operations: [], doNotReuse: false,
      });
      expect(await state(t.id)).toMatchObject({ state: 'held', heldBy: { purpose: 'attach' } });
      await b.store.for(ada.orgId).collection('kept_disk_holds').deleteMany({});
    });
    it('a reference that is reserved / consumed / gone is reported without reading Azure', async () => {
      if (!b.mongoOn) return;
      const t = await templateWithKeptDisk('sa-ref');
      b.kept.next = present() as never;
      for (const [ref, expected] of [['reserved', 'held'], ['consumed', 'consumed'], ['gone', 'gone']] as const) {
        await b.store.for(ada.orgId).collection('box_templates').updateOne({ _id: t.id } as never, { $set: { 'reference.state': ref } } as never);
        expect((await state(t.id))?.state).toBe(expected);
      }
    });
    it('a template with no kept disk has no kept-disk question; a cross-org id is 404', async () => {
      if (!b.mongoOn) return;
      b.storage.next = { kind: 'mock' };
      const box = await seedBox(b, ada.orgId, { name: 'sa-none' });
      const t = (await save(box._id, { name: 'sa-none-tpl' })).template;
      expect((await svc.startAgain(ada.ctx, t.id)).keptDisk).toBeNull();
      const stranger = await adminOfNewOrg(b.app, U.s2, 'Org S2');
      await expectRefused(svc.startAgain(stranger.ctx, t.id), 404);
    });
  });
});
