import { beforeEach, describe, expect, it } from 'vitest';
import { handle, resetMockState, setRole, setScenario } from '@idlezero/web-mock';
import type { BoxOperationV1, KeptDisksViewV1, VmDisk } from '@idlezero/contracts';

type Body = { error?: string; message?: string };
const msg = (r: { body: unknown }) => (r.body as Body).message;
const ops = () => handle('GET', '/mt/box-operations', undefined).body as BoxOperationV1[];
const kept = () => handle('GET', '/mt/disks?state=kept', undefined).body as KeptDisksViewV1;
const vms = () => handle('GET', '/mt/vms', undefined).body as Array<{ id: string; deleting?: true; zones?: string[] }>;

beforeEach(() => { resetMockState(); setRole('admin'); setScenario('healthy'); });

describe('box list projection', () => {
  it('carries zones (vm4 zonal) and no deleting flag by default', () => {
    const list = vms();
    expect(list.find((v) => v.id === 'vm4')!.zones).toEqual(['2']);
    expect(list.find((v) => v.id === 'vm1')!.zones).toEqual([]);
    expect(list.some((v) => 'deleting' in v)).toBe(false);
  });
  it('disks carry createdByApp + zones + their Azure instance id (REQ-BOX-TEMPLATE: the delete binds its choice to it)', () => {
    const d = handle('GET', '/mt/vms/vm1/disks', undefined).body as VmDisk[];
    expect(d.filter((x) => x.role === 'data').map((x) => x.createdByApp)).toEqual([true, false]);
    expect(d.every((x) => typeof x.instanceId === 'string' && x.instanceId.length > 0)).toBe(true);
    expect(new Set(d.map((x) => x.instanceId)).size).toBe(d.length); // one per disk
    expect(d[0].id).toMatch(/^\/subscriptions\/.+\/providers\/Microsoft\.Compute\/disks\//);
  });
});

describe('disk-identity-missing', () => {
  it('Azure does not return the instance id of the DATA disks (the os disk keeps it): the delete dialog must send them as not chosen', () => {
    setScenario('disk-identity-missing');
    const d = handle('GET', '/mt/vms/vm1/disks', undefined).body as VmDisk[];
    expect(d.filter((x) => x.role === 'data').every((x) => !('instanceId' in x))).toBe(true);
    expect(d.filter((x) => x.role === 'os').every((x) => typeof x.instanceId === 'string')).toBe(true);
  });
});

describe('DELETE /mt/vms/:id', () => {
  it('403 for non-admin, 400 for old fields, 400 bad value, 400 without a choice', () => {
    setRole('operator');
    expect(handle('DELETE', '/mt/vms/vm1', {}).status).toBe(403);
    setRole('admin');
    const old = handle('DELETE', '/mt/vms/vm1', { deleteDisks: true });
    expect(old.status).toBe(400); expect(msg(old)).toEqual(['property deleteDisks should not exist']); // Nest's array body
    expect(handle('DELETE', '/mt/vms/vm1', { dataDisks: 'maybe' }).status).toBe(400);
    const none = handle('DELETE', '/mt/vms/vm1', {});
    expect(none.status).toBe(400);
    expect(msg(none)).toBe('choose what happens to the data disks first: delete them, or keep them for later use');
  });
  it('a mock box → 204, row gone', () => {
    const made = handle('POST', '/billing/upgrade', { tier: 'professional' });
    expect(made.status).toBe(200);
    expect(handle('GET', '/billing/me', undefined).status).toBe(200); // the parked upgrade lands on the next billing read
    const created = handle('POST', '/mt/vms', { name: 'mock-one', accountId: 'ac1' });
    expect(created.status).toBe(200);
    const id = (created.body as { id: string }).id;
    expect(handle('DELETE', `/mt/vms/${id}`, undefined).status).toBe(204);
    expect(vms().some((v) => v.id === id)).toBe(false);
  });
  it('healthy + keep → completed, row gone, app disk kept with fromBox, non-app disk skipped', () => {
    const r = handle('DELETE', '/mt/vms/vm1', { dataDisks: 'keep' });
    expect(r.status).toBe(200);
    const op = r.body as BoxOperationV1;
    expect(op.state).toBe('completed');
    expect(op.allowed).toEqual({ resume: false, cancel: false, acknowledge: false });
    expect(vms().some((v) => v.id === 'vm1')).toBe(false);
    const skipped = op.steps.find((s) => s.name === 'orion-shared-scratch')!;
    expect(skipped).toMatchObject({ decision: 'skip-for-safety', status: 'skipped' });
    const k = kept().disks.find((d) => d.name === 'spot-devbox-orion-data-0')!;
    expect(k.fromBox).toEqual({ name: 'spot-devbox-orion', operationId: op.id });
    expect(kept().disks.some((d) => d.name === 'orion-shared-scratch')).toBe(false);
    expect(op.summary).toMatch(/^Deleted spot-devbox-orion\. 2 part\(s\) were kept/);
    expect(ops().some((o) => o.id === op.id)).toBe(true);
    console.log('COMPLETED', JSON.stringify(op, null, 1).slice(0, 400));
  });
  it('delete-partial → partial-failed, resume/ack allowed, cancel not; acknowledge closes', () => {
    setScenario('delete-partial');
    const op = handle('DELETE', '/mt/vms/vm3', { dataDisks: 'delete' }).body as BoxOperationV1;
    expect(op.state).toBe('partial-failed');
    expect(op.allowed).toEqual({ resume: true, cancel: false, acknowledge: true });
    expect(op.autoRetry.stoppedReason).toMatch(/needs you \(forbidden, AuthorizationFailed\)/);
    expect(op.summary).toContain('Resume tries again.');
    const ack = handle('POST', `/mt/box-operations/${op.id}/acknowledge`, undefined).body as BoxOperationV1;
    expect(ack).toMatchObject({ acknowledged: true, allowed: { resume: false, cancel: false, acknowledge: false } });
    expect(ack.summary).not.toContain('Resume');
    expect(handle('POST', `/mt/box-operations/${op.id}/acknowledge`, undefined).status).toBe(409);
    expect(handle('POST', `/mt/box-operations/${op.id}/resume`, undefined).status).toBe(409);
    console.log('PARTIAL', op.summary);
  });
  it('delete-partial → resume settles to completed', () => {
    setScenario('delete-partial');
    const op = handle('DELETE', '/mt/vms/vm3', { dataDisks: 'delete' }).body as BoxOperationV1;
    const res = handle('POST', `/mt/box-operations/${op.id}/resume`, undefined).body as BoxOperationV1;
    expect(res.state).toBe('completed');
  });
  it('delete-unknown → unknown, cancel allowed, box fenced; cancel → failed, released', () => {
    setScenario('delete-unknown');
    const op = handle('DELETE', '/mt/vms/vm2', {}).body as BoxOperationV1;
    expect(op.state).toBe('unknown');
    expect(op.allowed).toEqual({ resume: true, cancel: true, acknowledge: false });
    expect(op.autoRetry.count).toBe(1);
    expect(vms().find((v) => v.id === 'vm2')!.deleting).toBe(true);
    const fenced = handle('POST', '/mt/vms/vm2/start', undefined);
    expect(fenced.status).toBe(409);
    const c = handle('POST', `/mt/box-operations/${op.id}/cancel`, undefined).body as BoxOperationV1;
    expect(c.state).toBe('failed');
    expect(c.summary).toBe('spot-recovering was not deleted. cancelled by you — nothing was deleted');
    expect('deleting' in vms().find((v) => v.id === 'vm2')!).toBe(false);
  });
  it('delete-unknown → DELETE again resumes (real deleteVm) → completed', () => {
    setScenario('delete-unknown');
    handle('DELETE', '/mt/vms/vm2', {});
    const again = handle('DELETE', '/mt/vms/vm2', {});
    expect(again.status).toBe(200);
    expect((again.body as BoxOperationV1).state).toBe('completed');
  });
  it('delete-failed → failed, nothing deleted, box stays', () => {
    setScenario('delete-failed');
    const op = handle('DELETE', '/mt/vms/vm2', {}).body as BoxOperationV1;
    expect(op.state).toBe('failed');
    expect(op.summary).toMatch(/^spot-recovering was not deleted\. this box has Azure auto-delete settings/);
    expect(op.steps.slice(1).every((s) => s.status === 'not-run' || s.status === 'kept' || s.status === 'skipped')).toBe(true);
    expect(vms().some((v) => v.id === 'vm2')).toBe(true);
  });
  it('delete-busy → 409', () => {
    setScenario('delete-busy');
    const r = handle('DELETE', '/mt/vms/vm2', {});
    expect(r.status).toBe(409); expect(msg(r)).toBe('this box is already being deleted — see Operations in progress and finished');
  });
});

describe('box operations', () => {
  it('default list holds the seeded finished delete of a gone box; seen removes it; 404 unknown', () => {
    const list = ops();
    expect(list.map((o) => o.boxName)).toEqual(['spot-old-ci']);
    expect(handle('POST', '/mt/box-operations/op_seed-old-ci/seen', undefined).status).toBe(204);
    expect(ops()).toEqual([]);
    expect(handle('GET', '/mt/box-operations/op_seed-gpu-trial', undefined).status).toBe(200); // seen, still gettable
    const nf = handle('GET', '/mt/box-operations/nope', undefined);
    expect(nf.status).toBe(404); expect(msg(nf)).toBe('no such box operation');
    setRole('operator');
    expect(handle('GET', '/mt/box-operations', undefined).status).toBe(403);
  });
  it('box-ops-many: all open + 50 newest finished; vm2 fenced', () => {
    setScenario('box-ops-many');
    const list = ops();
    expect(list.filter((o) => o.state === 'unknown')).toHaveLength(1);
    expect(list.filter((o) => o.state === 'completed')).toHaveLength(50);
    expect(list[0]).toMatchObject({ boxId: 'vm2', allowed: { resume: true, cancel: false, acknowledge: false } });
    expect(vms().find((v) => v.id === 'vm2')!.deleting).toBe(true);
    setScenario('healthy');
    expect('deleting' in vms().find((v) => v.id === 'vm2')!).toBe(false);
  });
});

describe('kept disks', () => {
  it('list needs state=kept; 3 seeds; delete name mismatch / instance mismatch / ok', () => {
    expect(handle('GET', '/mt/disks', undefined).status).toBe(400);
    const v = kept();
    expect(v.disks.map((d) => d.name).sort()).toEqual(['adl-datasets-zrs', 'gpu-scratch-z1', 'spot-old-ci-data-0']);
    expect(v.unavailable).toEqual([]);
    const d = v.disks.find((x) => x.name === 'spot-old-ci-data-0')!;
    const url = `/mt/disks/${encodeURIComponent(d.id)}`;
    const bad = handle('DELETE', url, { confirmName: 'nope', instanceId: d.instanceId });
    expect(bad.status).toBe(400); expect(msg(bad)).toBe('the typed name does not match the disk — nothing was deleted');
    expect(handle('DELETE', url, { confirmName: d.name, instanceId: 'other' }).status).toBe(409);
    const good = handle('DELETE', url, { confirmName: d.name, instanceId: d.instanceId });
    expect(good.body).toMatchObject({ state: 'deleted' });
    expect(kept().disks.some((x) => x.id === d.id)).toBe(false);
  });
  it('status present for a kept disk; kept-disks-edge: unavailable + null instanceId; accepted → deleting ×2 → gone', () => {
    const d = kept().disks.find((x) => x.name === 'adl-datasets-zrs')!;
    const st = (iid: string) => handle('GET', `/mt/disks/status?id=${encodeURIComponent(d.id)}&instanceId=${encodeURIComponent(iid)}`, undefined).body;
    expect(st(d.instanceId!)).toEqual({ state: 'present', attachedTo: null });
    setScenario('kept-disks-edge');
    const v = kept();
    expect(v.unavailable).toHaveLength(1);
    expect(v.disks.find((x) => x.name === 'adl-imported-noid')!.instanceId).toBeNull();
    const r = handle('DELETE', `/mt/disks/${encodeURIComponent(d.id)}`, { confirmName: d.name, instanceId: d.instanceId });
    expect(r.body).toMatchObject({ state: 'accepted' });
    expect(kept().disks.find((x) => x.id === d.id)!.deleting).toBe(true);
    expect([st(d.instanceId!), st(d.instanceId!), st(d.instanceId!)].map((x) => (x as { state: string }).state)).toEqual(['deleting', 'deleting', 'gone']);
    expect(kept().disks.some((x) => x.id === d.id)).toBe(false);
  });
  it('attach: placement refusal, success moves disk onto the box, fence refusal, non-admin 403', () => {
    const v = kept();
    const z1 = v.disks.find((x) => x.name === 'gpu-scratch-z1')!;
    const refused = handle('POST', '/mt/vms/vm4/disks/attach-existing', { diskId: z1.id });
    expect(refused.status).toBe(409);
    expect(msg(refused)).toBe('that disk cannot be attached to this box: the disk is in zone 1 and the box in zone 2');
    const zrs = v.disks.find((x) => x.name === 'adl-datasets-zrs')!;
    expect(handle('POST', '/mt/vms/vm4/disks/attach-existing', { diskId: zrs.id }).status).toBe(204);
    expect((handle('GET', '/mt/vms/vm4/disks', undefined).body as VmDisk[]).some((x) => x.name === 'adl-datasets-zrs' && x.createdByApp)).toBe(true);
    expect(kept().disks.some((x) => x.id === zrs.id)).toBe(false);
    const status = handle('GET', `/mt/disks/status?id=${encodeURIComponent(zrs.id)}&instanceId=${encodeURIComponent(zrs.instanceId!)}`, undefined).body;
    expect(status).toEqual({ state: 'present', attachedTo: '/x/vm4' });
    const ci = v.disks.find((x) => x.name === 'spot-old-ci-data-0')!;
    const cross = handle('POST', '/mt/vms/vm4/disks/attach-existing', { diskId: ci.id }); // acc1 disk, acc2 box
    expect(cross.status).toBe(404);
    setRole('operator');
    expect(handle('POST', '/mt/vms/vm1/disks/attach-existing', { diskId: ci.id }).status).toBe(403);
    setRole('admin');
    setScenario('delete-unknown');
    handle('DELETE', '/mt/vms/vm2', {});
    const f = handle('POST', '/mt/vms/vm2/disks/attach-existing', { diskId: ci.id });
    expect(f.status).toBe(409); expect(msg(f)).toBe('this box is being deleted — the action was refused (see Operations in progress and finished)');
    setScenario('healthy');
    expect(handle('POST', '/mt/vms/vm1/disks/attach-existing', { diskId: ci.id }).status).toBe(204);
  });
  it('create with a kept disk: 400 both / 400 not live', () => {
    const both = handle('POST', '/mt/vms', { name: 'kd-box', accountId: 'ac1', dataDiskGb: 64, existingDataDiskId: '/x' });
    expect(msg(both)).toBe('choose a new data disk OR a kept disk, not both');
    const live = handle('POST', '/mt/vms', { name: 'kd-box', accountId: 'ac1', existingDataDiskId: '/x' });
    expect(msg(live)).toBe('a kept disk can only be attached to a real box (live create)');
  });
  it('detach-keep of an app disk makes it a kept disk; reset restores seeds', () => {
    const d = (handle('GET', '/mt/vms/vm3/disks', undefined).body as VmDisk[]).find((x) => x.role === 'data')!;
    expect(handle('POST', '/mt/vms/vm3/disks/detach', { diskId: d.id, deleteDisk: false }).body).toEqual({ deleted: false });
    expect(kept().disks.find((x) => x.id === d.id)).toMatchObject({ fromBox: null, keptSince: null });
    resetMockState();
    expect(kept().disks).toHaveLength(3);
  });
});

describe('W6 mock scenarios added after review (design §7)', () => {
  it('delete-running: an attempt alive allows nothing, the box is fenced, Resume is refused as busy', () => {
    setScenario('delete-running');
    const op = ops().find((o) => o.id === 'op_running')!;
    expect(op).toMatchObject({ state: 'running', allowed: { resume: false, cancel: false, acknowledge: false } });
    expect(op.summary).not.toMatch(/Resume/);
    expect(vms().find((v) => v.id === 'vm1')!.deleting).toBe(true);
    expect(handle('POST', '/mt/box-operations/op_running/resume', undefined).status).toBe(409);
  });
  it('kept-disk-stuck: accepted, then `deleting` on every read — never gone', () => {
    setScenario('kept-disk-stuck');
    const d = kept().disks[0];
    expect((handle('DELETE', `/mt/disks/${encodeURIComponent(d.id)}`, { confirmName: d.name, instanceId: d.instanceId }).body as { state: string }).state).toBe('accepted');
    for (let i = 0; i < 25; i += 1) {
      const st = handle('GET', `/mt/disks/status?id=${encodeURIComponent(d.id)}&instanceId=${d.instanceId}`, undefined);
      expect((st.body as { state: string }).state).toBe('deleting');
    }
  });
  it('spend-off: the money switch reads off', () => {
    setScenario('spend-off');
    expect((handle('GET', '/mt/vms/provision-config', undefined).body as { spendEnabled: boolean }).spendEnabled).toBe(false);
  });
  it('status never describes a disk the app did not create (W6-G1 parity)', () => {
    const theirs = (handle('GET', '/mt/vms/vm1/disks', undefined).body as VmDisk[]).find((x) => x.createdByApp === false)!;
    expect(handle('GET', `/mt/disks/status?id=${encodeURIComponent(theirs.id)}&instanceId=guess`, undefined).body).toEqual({ state: 'gone', attachedTo: null });
  });
});

describe('W6 mock parity after review round 2 (J1–J5)', () => {
  it('J1 spend-off: a spend action is refused with the server\'s money-switch words, after its own checks', () => {
    setScenario('spend-off');
    const r = handle('POST', '/mt/vms/vm2/disks', { sizeGiB: 64, sku: 'StandardSSD_LRS' });
    expect(r.status).toBe(409);
    expect(msg(r)).toBe("Adding a data disk creates or enlarges a billed Azure resource and needs the owner's money switch (ALLOW_LIVE_VM_CREATE=true) for this run — it is off");
    expect(handle('POST', '/mt/vms/vm2/disks', { sizeGiB: 0, sku: 'StandardSSD_LRS' }).status).toBe(400); // the request's own check first
  });
  it('J2 attach-existing: the role guard answers first, with its own words, even for a missing box', () => {
    setRole('operator');
    for (const id of ['vm1', 'no-such-box']) {
      const r = handle('POST', `/mt/vms/${id}/disks/attach-existing`, { diskId: 'x' });
      expect(r.status).toBe(403);
      expect(msg(r)).toBe('requires org role: org-admin');
    }
  });
  it('J3 delete-running: refused in the server\'s order — eligibility first, then the registry; a box action without the pointer', () => {
    setScenario('delete-running');
    for (const a of ['resume', 'cancel']) {
      expect(msg(handle('POST', `/mt/box-operations/op_running/${a}`, undefined))).toBe('another action is running on this box — try again when it has finished');
    }
    // acknowledge checks its own eligibility BEFORE the registry (box-operations.service.ts acknowledge)
    expect(msg(handle('POST', '/mt/box-operations/op_running/acknowledge', undefined))).toBe('only a partly failed delete can be acknowledged');
    expect(msg(handle('POST', '/mt/vms/vm1/start', undefined))).toBe('this box is being deleted — the action was refused');
  });
  it('J4 validation: Nest\'s full message array, in class-validator\'s order', () => {
    const d = kept().disks[0];
    const r = handle('DELETE', `/mt/disks/${encodeURIComponent(d.id)}`, {});
    expect(r).toEqual({ status: 400, body: { error: 'Bad Request', statusCode: 400, message: [
      'confirmName must be shorter than or equal to 80 characters', 'confirmName must be longer than or equal to 1 characters', 'confirmName must be a string',
      'instanceId must be shorter than or equal to 64 characters', 'instanceId must be longer than or equal to 1 characters', 'instanceId must be a string',
    ] } });
    expect((handle('DELETE', '/mt/vms/vm1', { deleteDisks: true, dataDisks: 'x' }).body as { message: string[] }).message)
      .toEqual(['property deleteDisks should not exist', 'dataDisks must be one of the following values: delete, keep']);
  });
  it('J4-R2: the kept list lists every query refusal; attach to a missing box uses the server\'s words', () => {
    expect((handle('GET', '/mt/disks?state=wrong&extra=x', undefined).body as { message: string[] }).message)
      .toEqual(['property extra should not exist', 'state must be one of the following values: kept']);
    expect(msg(handle('POST', '/mt/vms/no-such-box/disks/attach-existing', { diskId: 'x' }))).toBe('vm not found');
  });
  it('J5 the money switch can be unreadable, and an accepted delete can end present — or present and attached', () => {
    setScenario('error');
    expect(handle('GET', '/mt/vms/provision-config', undefined).status).toBe(500);
    setScenario('kept-disk-not-deleted');
    const list = kept().disks;
    const lrs = list.find((x) => x.sku === 'StandardSSD_LRS')!;
    const zrs = list.find((x) => x.sku === 'Premium_ZRS')!;
    for (const d of [lrs, zrs]) handle('DELETE', `/mt/disks/${encodeURIComponent(d.id)}`, { confirmName: d.name, instanceId: d.instanceId });
    expect(handle('GET', `/mt/disks/status?id=${encodeURIComponent(lrs.id)}&instanceId=${lrs.instanceId}`, undefined).body).toEqual({ state: 'present', attachedTo: null });
    const st = handle('GET', `/mt/disks/status?id=${encodeURIComponent(zrs.id)}&instanceId=${zrs.instanceId}`, undefined).body as { state: string; attachedTo: string | null };
    expect(st.state).toBe('present');
    expect(st.attachedTo).toMatch(/vm4$/);
    expect(kept().disks.some((x) => x.id === zrs.id)).toBe(false); // attached → no longer a kept disk
  });
});

describe('W6 mock parity after review round 4', () => {
  it('R4-J1 attach-existing validates the body BEFORE looking up the box (a missing box with a bad body is a 400)', () => {
    const r = handle('POST', '/mt/vms/no-such-box/disks/attach-existing', {});
    expect(r.status).toBe(400);
    expect(msg(r)).toEqual(['diskId must be shorter than or equal to 512 characters', 'diskId must be longer than or equal to 1 characters', 'diskId must be a string']);
    expect(handle('POST', '/mt/vms/no-such-box/disks/attach-existing', { diskId: 'x' }).status).toBe(404);
  });
  it('R4-J2 a repeated query parameter is an array, as Nest receives it — never its last value', () => {
    expect(handle('GET', '/mt/disks?state=wrong&state=kept', undefined).status).toBe(400);
    const d = kept().disks[0];
    const r = handle('GET', `/mt/disks/status?id=${encodeURIComponent(d.id)}&id=${encodeURIComponent(d.id)}&instanceId=${d.instanceId}`, undefined);
    expect(r.status).toBe(400);
    expect(msg(r)).toEqual(['id must be shorter than or equal to 400 characters', 'id must be longer than or equal to 1 characters', 'id must be a string']);
  });
});

describe('W6 mock parity after review round 5', () => {
  it('R5-J1 a box whose row the delete removed is not fenced: the request reaches its own checks', () => {
    setScenario('delete-partial');
    expect(handle('DELETE', '/mt/vms/vm1', { dataDisks: 'keep' }).status).toBe(200); // partial-failed: open, row removed
    expect(handle('POST', '/mt/vms/vm1/disks/attach-existing', {}).status).toBe(400);
    const r = handle('POST', '/mt/vms/vm1/disks/attach-existing', { diskId: 'x' });
    expect(r.status).toBe(404);
    expect(msg(r)).toBe('vm not found');
  });
  it('R6-J1 an attempt still running refuses box actions even after it removed the box row — before any lookup', () => {
    setScenario('delete-running');
    expect(vms().some((v) => v.id === 'vm-gone-tear-down')).toBe(false); // no row
    for (const [m, p, b] of [['POST', '/mt/vms/vm-gone-tear-down/start', undefined], ['POST', '/mt/vms/vm-gone-tear-down/redeploy', undefined],
      ['PUT', '/mt/vms/vm-gone-tear-down/schedule', { enabled: false }]] as const) {
      const r = handle(m, p, b);
      expect(r.status).toBe(409);
      expect(msg(r)).toBe('this box is being deleted — the action was refused');
    }
    setRole('auditor');
    expect(handle('POST', '/mt/vms/vm-gone-tear-down/redeploy', undefined).status).toBe(403); // the role guard still comes first
  });
});
