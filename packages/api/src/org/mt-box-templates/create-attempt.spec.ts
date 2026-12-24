import {
  attemptStatusOf, CREATE_FAILED_SAFELY, decideCompensationReap, decideReplay, decideStaleReap, handOverVerdict, isSettled, leftoversOf,
  reapedRecordResolved, requiredKeys, REQUEST_ID_REUSED, resolveAll, resolveIntended, safeStoredError, settleFailure,
  type AzureEvidence, type OperationReading, type ResourceReading,
} from './create-attempt';
import type { AttemptRowView, CreateProgress, CreateTombstoneDoc, IntendedResource, OperationRecord, RequestedManifest } from './box-template.types';

const HASH = 'h1';
const requested = (over: Partial<RequestedManifest> = {}): RequestedManifest => ({
  publicIp: true, dataDisk: { kind: 'new', sizeGb: 64, sku: 'Premium_LRS' }, osDiskGb: 64, schedule: null, size: 's', region: 'eastus', ...over,
});
const intent = (key: IntendedResource['key'], id: string | null = `/id/${key}`): IntendedResource => ({ key, name: `n-${key}`, id, at: '2026-10-27T10:00:00Z' });
const op = (key: OperationRecord['key'], purpose: OperationRecord['purpose'] = 'create'): OperationRecord => ({ key, purpose, url: `op://${purpose}/${key}`, acceptedAt: '2026-10-27T10:00:01Z' });

const row = (over: Partial<AttemptRowView> = {}): AttemptRowView => ({
  _id: 'v1', azureId: 'pending:v1', accountId: 'a1', name: 'box', powerState: 'creating', createRequestId: 'r1', payloadHash: HASH,
  createState: null, createLeftovers: [], createProgress: null, fromTemplate: null, ...over,
});
const tomb = (over: Partial<CreateTombstoneDoc> = {}): CreateTombstoneDoc => ({
  _id: 't1', orgId: 'o', requestId: 'r1', state: 'deleted', payloadHash: HASH, accountId: 'a1', boxName: 'box', boxId: 'v1', error: null,
  fromTemplate: null, createProgress: null, resolved: false, appends: [], createdAt: new Date(), ...over,
});

/** A scripted Azure: operation readings by URL, resource readings by key, and a call log to check the ORDER of reads. */
function evidence(ops: Record<string, OperationReading>, res: Record<string, ResourceReading>) {
  const log: string[] = [];
  const ev: AzureEvidence = {
    readOperation: async (url) => { log.push(`op:${url}`); return ops[url] ?? 'unreadable'; },
    readResource: async (r) => { log.push(`res:${r.key}`); return res[r.key] ?? 'unreadable'; },
  };
  return { ev, log };
}

describe('decideReplay — the replay answers (design §3.2 (1)–(3), §5 last column)', () => {
  it('no row, no tombstone → proceed as a new attempt', () => {
    expect(decideReplay({ row: null, tombstone: null, hash: HASH })).toEqual({ action: 'proceed' });
  });

  it('a row with a DIFFERENT payload hash → 409 REQUEST_ID_REUSED (no attempt marker)', () => {
    const d = decideReplay({ row: row(), tombstone: null, hash: 'other' });
    expect(d).toMatchObject({ action: 'reject', status: 409, body: { code: REQUEST_ID_REUSED } });
    if (d.action === 'reject') expect(d.body).not.toHaveProperty('attempt');
  });

  it.each([
    ['a pending row', row(), 'CREATE_IN_PROGRESS'],
    ['a timed-out row', row({ powerState: 'create-timeout' }), 'CREATE_IN_PROGRESS'],
    ['compensation-unresolved', row({ createState: 'compensation-unresolved', createLeftovers: [{ kind: 'data-disk', id: 'd', name: 'd', status: 'unknown' }] }), 'CREATE_UNRESOLVED'],
    ['landed-incomplete', row({ azureId: '/subscriptions/s/vm', createState: 'landed-incomplete' }), 'CREATE_LANDED_INCOMPLETE'],
  ])('%s → 409 %s', (_n, r, code) => {
    expect(decideReplay({ row: r, tombstone: null, hash: HASH })).toMatchObject({ action: 'reject', status: 409, body: { code } });
  });

  it('CREATE_UNRESOLVED carries the leftovers; CREATE_LANDED_INCOMPLETE carries the box id', () => {
    const l = [{ kind: 'os-disk', id: '/id/os', name: 'os', status: 'unknown' as const }];
    const u = decideReplay({ row: row({ createState: 'compensation-unresolved', createLeftovers: l }), tombstone: null, hash: HASH });
    expect(u.action === 'reject' && u.body.leftovers).toEqual(l);
    const li = decideReplay({ row: row({ _id: 'vL', azureId: '/subscriptions/s/vm', createState: 'landed-incomplete' }), tombstone: null, hash: HASH });
    expect(li.action === 'reject' && li.body.boxId).toBe('vL');
  });

  it('a live complete row → dedupe: the SAME box, nothing created', () => {
    expect(decideReplay({ row: row({ _id: 'vLive', azureId: '/subscriptions/s/vm' }), tombstone: null, hash: HASH })).toEqual({ action: 'dedupe', boxId: 'vLive' });
  });

  it('tombstone deleted → CREATE_DELETED; reaped-unresolved → CREATE_REAPED', () => {
    expect(decideReplay({ row: null, tombstone: tomb({ state: 'deleted' }), hash: HASH })).toMatchObject({ body: { code: 'CREATE_DELETED' } });
    expect(decideReplay({ row: null, tombstone: tomb({ state: 'reaped-unresolved' }), hash: HASH })).toMatchObject({ body: { code: 'CREATE_REAPED' } });
  });

  it('a RESOLVED reaped record lets the id proceed; an unresolved one never does', () => {
    expect(decideReplay({ row: null, tombstone: tomb({ state: 'reaped-unresolved', resolved: true }), hash: HASH })).toEqual({ action: 'proceed' });
    expect(decideReplay({ row: null, tombstone: tomb({ state: 'reaped-unresolved', resolved: false }), hash: HASH }).action).toBe('reject');
  });

  it('failed-safely replays the FIRST structured error with state failed-safely (AC6: a second submit creates nothing)', () => {
    const d = decideReplay({
      row: null, hash: HASH,
      tombstone: tomb({ state: 'failed-safely', error: { status: 502, body: { message: 'Creating the box failed: quota', code: 'azure-quota', category: 'quota' } } }),
    });
    expect(d).toMatchObject({ action: 'reject', status: 502, body: { code: CREATE_FAILED_SAFELY, state: 'failed-safely', category: 'quota', message: 'Creating the box failed: quota' } });
  });

  it('failed-safely without a stored error still answers (409), never proceeds', () => {
    expect(decideReplay({ row: null, tombstone: tomb({ state: 'failed-safely', error: null }), hash: HASH })).toMatchObject({ status: 409, body: { state: 'failed-safely' } });
  });

  it('a tombstone with a different payload → REQUEST_ID_REUSED before anything else', () => {
    expect(decideReplay({ row: null, tombstone: tomb(), hash: 'other' })).toMatchObject({ body: { code: REQUEST_ID_REUSED } });
  });

  it('a legacy row with no stored hash is not rejected on the hash', () => {
    expect(decideReplay({ row: row({ payloadHash: null }), tombstone: null, hash: 'anything' })).toMatchObject({ body: { code: 'CREATE_IN_PROGRESS' } });
  });

  it('a row wins over a tombstone', () => {
    expect(decideReplay({ row: row(), tombstone: tomb({ state: 'deleted' }), hash: HASH })).toMatchObject({ body: { code: 'CREATE_IN_PROGRESS' } });
  });
});

describe('attemptStatusOf — the readable state of an attempt', () => {
  it('maps every state of the contract', () => {
    const s = (r: AttemptRowView | null, t: CreateTombstoneDoc | null) => attemptStatusOf('r1', r, t);
    expect(s(row(), null)).toMatchObject({ state: 'pending', boxId: null });
    expect(s(row({ powerState: 'create-timeout' }), null)).toMatchObject({ state: 'timed-out', boxId: null });
    expect(s(row({ createState: 'compensation-unresolved', createLeftovers: [{ kind: 'nic', id: 'n', name: 'n', status: 'unknown' }] }), null))
      .toMatchObject({ state: 'compensation-unresolved', boxId: null, leftovers: [{ id: 'n' }] });
    expect(s(row({ _id: 'vL', azureId: '/subscriptions/s/vm', createState: 'landed-incomplete' }), null)).toMatchObject({ state: 'landed-incomplete', boxId: 'vL' });
    expect(s(row({ _id: 'vOk', azureId: '/subscriptions/s/vm' }), null)).toMatchObject({ state: 'succeeded', boxId: 'vOk' });
    expect(s(null, tomb({ state: 'deleted', boxId: 'vD' }))).toMatchObject({ state: 'deleted', boxId: 'vD' });
    expect(s(null, tomb({ state: 'failed-safely' }))).toMatchObject({ state: 'failed-safely', boxId: null });
    expect(s(null, tomb({ state: 'reaped-unresolved', createProgress: { requested: requested(), intended: [intent('data-disk')], verified: [], operations: [] } })))
      .toMatchObject({ state: 'reaped-unresolved', leftovers: [{ kind: 'data-disk', id: '/id/data-disk', status: 'unknown' }] });
  });

  it('nothing known → null (the route answers 404, which the client reads as "not yet reserved")', () => {
    expect(attemptStatusOf('r1', null, null)).toBeNull();
  });

  it('a resolved reaped record lists no leftovers', () => {
    expect(attemptStatusOf('r1', null, tomb({ state: 'reaped-unresolved', resolved: true, createProgress: { requested: requested(), intended: [intent('nic')], verified: [], operations: [] } }))?.leftovers).toEqual([]);
  });
});

describe('attemptStatusOf — who closed a reaped record (`resolvedBy`, additive)', () => {
  const closed = (kind: 'operation-result' | 'discovered' | 'operator-checked') =>
    attemptStatusOf('r1', null, tomb({ state: 'reaped-unresolved', resolved: true, appends: [{ at: new Date(), kind, detail: 'x' }] }));
  it.each(['operation-result', 'discovered', 'operator-checked'] as const)('a record closed by %s says so', (kind) => {
    expect(closed(kind)).toMatchObject({ state: 'reaped-unresolved', leftovers: [], resolvedBy: kind });
  });
  it('an OPEN record, a legacy resolved one with no append, and the other states carry no resolvedBy', () => {
    expect(attemptStatusOf('r1', null, tomb({ state: 'reaped-unresolved', resolved: false }))).not.toHaveProperty('resolvedBy');
    expect(attemptStatusOf('r1', null, tomb({ state: 'reaped-unresolved', resolved: true, appends: [] }))).not.toHaveProperty('resolvedBy');
    expect(attemptStatusOf('r1', null, tomb({ state: 'deleted' }))).not.toHaveProperty('resolvedBy');
  });
});

describe('resolveIntended — proof of (non-)existence (R5-02, R6-02, R7-02)', () => {
  it('NO operation recorded and the resource reads absent → UNCONFIRMED (absence alone is never proof)', async () => {
    const { ev } = evidence({}, { 'data-disk': 'absent' });
    expect((await resolveIntended(intent('data-disk'), [], ev)).state).toBe('unconfirmed');
  });

  it('NO operation recorded but a positive read → leftover', async () => {
    const { ev } = evidence({}, { 'data-disk': 'present' });
    expect((await resolveIntended(intent('data-disk'), [], ev)).state).toBe('leftover');
  });

  it('NO operation and an unreadable resource → unknown', async () => {
    expect((await resolveIntended(intent('nic'), [], evidence({}, {}).ev)).state).toBe('unknown');
  });

  it('a TERMINAL operation + a read AFTER it showing absent → proven-absent; the resource is read strictly after the operation', async () => {
    const { ev, log } = evidence({ 'op://create/nic': 'Failed' }, { nic: 'absent' });
    expect((await resolveIntended(intent('nic'), [op('nic')], ev)).state).toBe('proven-absent');
    expect(log).toEqual(['op:op://create/nic', 'res:nic']);
  });

  it.each(['Succeeded', 'Failed', 'Canceled'] as const)('terminal %s + present → leftover (Azure documents failed provisioning that leaves the resource)', async (t) => {
    const { ev } = evidence({ 'op://create/os-disk': t }, { 'os-disk': 'present' });
    expect((await resolveIntended(intent('os-disk'), [op('os-disk')], ev)).state).toBe('leftover');
  });

  it('a NON-terminal operation → pending, and the resource is NOT consulted (a terminal operation alone, or a read alone, proves nothing)', async () => {
    const { ev, log } = evidence({ 'op://create/vm': 'InProgress' }, { vm: 'absent' });
    expect((await resolveIntended(intent('vm'), [op('vm')], ev)).state).toBe('pending');
    expect(log).toEqual(['op:op://create/vm']);
  });

  it('an unreadable operation → unknown; a terminal one with an unreadable resource → unknown', async () => {
    expect((await resolveIntended(intent('vm'), [op('vm')], evidence({}, { vm: 'absent' }).ev)).state).toBe('unknown');
    expect((await resolveIntended(intent('vm'), [op('vm')], evidence({ 'op://create/vm': 'Succeeded' }, {}).ev)).state).toBe('unknown');
  });

  it('our own compensation DELETE: terminal + absent → removed; terminal + still present → leftover; running → pending', async () => {
    const ops = [op('data-disk'), op('data-disk', 'delete')];
    expect((await resolveIntended(intent('data-disk'), ops, evidence({ 'op://create/data-disk': 'Succeeded', 'op://delete/data-disk': 'Succeeded' }, { 'data-disk': 'absent' }).ev)).state).toBe('removed');
    expect((await resolveIntended(intent('data-disk'), ops, evidence({ 'op://create/data-disk': 'Succeeded', 'op://delete/data-disk': 'Failed' }, { 'data-disk': 'present' }).ev)).state).toBe('leftover');
    expect((await resolveIntended(intent('data-disk'), ops, evidence({ 'op://create/data-disk': 'Succeeded', 'op://delete/data-disk': 'InProgress' }, {}).ev)).state).toBe('pending');
  });

  it('operations of OTHER resources are not evidence for this one', async () => {
    const { ev } = evidence({ 'op://create/nic': 'Succeeded' }, { 'public-ip': 'absent' });
    expect((await resolveIntended(intent('public-ip'), [op('nic')], ev)).state).toBe('unconfirmed');
  });
});

describe('settleFailure — §5 rows 3–5', () => {
  const two = [intent('nic'), intent('data-disk')];

  it('the provisioner rejected BEFORE its first Azure write (intended empty) → failed-safely, no evidence needed', () => {
    expect(settleFailure({ intended: [] }, [])).toEqual({ state: 'failed-safely' });
  });

  it('every intended resource proven absent-or-removed → failed-safely', async () => {
    const { ev } = evidence({ 'op://create/nic': 'Failed', 'op://create/data-disk': 'Succeeded', 'op://delete/data-disk': 'Succeeded' }, { nic: 'absent', 'data-disk': 'absent' });
    const ops = [op('nic'), op('data-disk'), op('data-disk', 'delete')];
    expect(settleFailure({ intended: two }, await resolveAll({ intended: two, operations: ops }, ev))).toEqual({ state: 'failed-safely' });
  });

  it('ANY resource unproven → compensation-unresolved with that resource listed by exact id (AC13: an orphaned OS disk with no tag but present)', async () => {
    const intended = [intent('nic'), intent('os-disk', '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Compute/disks/box-osdisk')];
    const { ev } = evidence({ 'op://create/nic': 'Failed', 'op://create/os-disk': 'Failed' }, { nic: 'absent', 'os-disk': 'present' });
    const out = settleFailure({ intended }, await resolveAll({ intended, operations: [op('nic'), op('os-disk')] }, ev));
    expect(out).toEqual({
      state: 'compensation-unresolved',
      leftovers: [{ kind: 'os-disk', id: '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Compute/disks/box-osdisk', name: 'n-os-disk', status: 'failed' }],
    });
  });

  it('AC13: a FAILED data-disk cleanup (delete op terminal Failed, disk present) is a leftover by id; reading that id later as gone resolves it', async () => {
    const intended = [intent('data-disk', '/id/dd')];
    const ops = [op('data-disk'), op('data-disk', 'delete')];
    const first = settleFailure({ intended }, await resolveAll({ intended, operations: ops }, evidence({ 'op://create/data-disk': 'Succeeded', 'op://delete/data-disk': 'Failed' }, { 'data-disk': 'present' }).ev));
    expect(first).toMatchObject({ state: 'compensation-unresolved', leftovers: [{ id: '/id/dd', status: 'failed' }] });
    const later = settleFailure({ intended }, await resolveAll({ intended, operations: ops }, evidence({ 'op://create/data-disk': 'Succeeded', 'op://delete/data-disk': 'Succeeded' }, { 'data-disk': 'absent' }).ev));
    expect(later).toEqual({ state: 'failed-safely' });
  });

  it('an intended resource nobody looked at counts as unproven (unknown), never as fine', () => {
    const out = settleFailure({ intended: two }, [{ resource: two[0], state: 'proven-absent' }]);
    expect(out).toMatchObject({ state: 'compensation-unresolved', leftovers: [{ kind: 'data-disk', status: 'unknown' }] });
  });

  it('no operation recorded (crash between send and record) stays unresolved INDEFINITELY — absence is not proof', async () => {
    const intended = [intent('data-disk')];
    const out = settleFailure({ intended }, await resolveAll({ intended, operations: [] }, evidence({}, { 'data-disk': 'absent' }).ev));
    expect(out).toMatchObject({ state: 'compensation-unresolved', leftovers: [{ kind: 'data-disk', status: 'unknown' }] });
  });

  it('leftoversOf lists everything not proven away and nothing that is', () => {
    const r = [
      { resource: intent('nic'), state: 'removed' as const }, { resource: intent('vm'), state: 'pending' as const },
      { resource: intent('os-disk'), state: 'leftover' as const },
    ];
    expect(leftoversOf(r).map((l) => [l.kind, l.status])).toEqual([['vm', 'unknown'], ['os-disk', 'failed']]);
    expect(isSettled('removed') && isSettled('proven-absent')).toBe(true);
    expect(['leftover', 'pending', 'unconfirmed', 'unknown'].some((s) => isSettled(s as never))).toBe(false);
  });
});

describe('reaper decisions — §5 rows 9–10', () => {
  it('compensation-unresolved: every leftover proven → retain terminal history and require a new ID for retry', async () => {
    const intended = [intent('nic')];
    const resolved = await resolveAll({ intended, operations: [op('nic')] }, evidence({ 'op://create/nic': 'Failed' }, { nic: 'absent' }).ev);
    expect(decideCompensationReap({ intended }, resolved)).toEqual({ action: 'retain-terminal-history' });
  });
  it('compensation-unresolved: a resource with no terminal evidence stays unresolved', async () => {
    const intended = [intent('nic')];
    const resolved = await resolveAll({ intended, operations: [op('nic')] }, evidence({ 'op://create/nic': 'InProgress' }, { nic: 'absent' }).ev);
    expect(decideCompensationReap({ intended }, resolved)).toMatchObject({ action: 'keep-unresolved', leftovers: [{ kind: 'nic' }] });
  });
  it('a stale pending row whose VM landed is handed over; one with no VM becomes a reaped-unresolved record (never lost)', () => {
    expect(decideStaleReap(true)).toEqual({ action: 'handover' });
    expect(decideStaleReap(false)).toEqual({ action: 'tombstone-reaped-unresolved' });
  });
  it('a reaped record resolves on a discovered VM, or when every intended resource is proven — never on an empty list', () => {
    const proven = [{ resource: intent('nic'), state: 'proven-absent' as const }];
    const open = [{ resource: intent('nic'), state: 'pending' as const }];
    expect(reapedRecordResolved(open, true)).toBe(true);
    expect(reapedRecordResolved(proven, false)).toBe(true);
    expect(reapedRecordResolved(open, false)).toBe(false);
    expect(reapedRecordResolved([], false)).toBe(false);
  });
});

describe('handOverVerdict — AC6 hand-over: landed-incomplete when a requested resource is not verified (R4-02)', () => {
  const v = (...keys: IntendedResource['key'][]) => keys.map((key) => ({ key, instanceId: null, at: 't' }));
  const all = ['vm', 'nic', 'public-ip', 'nsg', 'os-disk', 'data-disk'] as const;

  it('requiredKeys follows the manifest', () => {
    expect(requiredKeys(requested({ publicIp: false, dataDisk: { kind: 'none' } }))).toEqual(['vm', 'nic', 'os-disk']);
    expect(requiredKeys(requested({ publicIp: true, dataDisk: { kind: 'kept', diskId: 'd', instanceId: 'i' } }))).toEqual(['vm', 'nic', 'os-disk', 'public-ip', 'nsg', 'data-disk']);
  });

  it('everything requested is verified → complete', () => {
    expect(handOverVerdict({ requested: requested(), intended: all.map((k) => intent(k)), verified: v(...all) })).toEqual({ complete: true, missing: [] });
  });

  it('the NEW data disk was requested and never verified → incomplete, even if it was never intended (crash before the disk)', () => {
    const verdict = handOverVerdict({ requested: requested(), intended: [intent('vm'), intent('nic')], verified: v('vm', 'nic', 'os-disk', 'public-ip', 'nsg') });
    expect(verdict).toEqual({ complete: false, missing: ['data-disk'] });
  });

  it('a KEPT data disk that is not in the VM\'s disk list → incomplete (the hold is kept, the reference not consumed)', () => {
    const verdict = handOverVerdict({
      requested: requested({ dataDisk: { kind: 'kept', diskId: 'd', instanceId: 'i' }, publicIp: false }),
      intended: [intent('data-disk')], verified: v('vm', 'nic', 'os-disk'),
    });
    expect(verdict.missing).toEqual(['data-disk']);
  });

  it('a requested public IP that was not verified → incomplete', () => {
    expect(handOverVerdict({ requested: requested({ dataDisk: { kind: 'none' } }), intended: [], verified: v('vm', 'nic', 'os-disk', 'nsg') }).missing).toEqual(['public-ip']);
  });

  it('nothing requested beyond the basics and nothing verified → everything basic is missing', () => {
    expect(handOverVerdict({ requested: requested({ publicIp: false, dataDisk: { kind: 'none' } }), intended: [], verified: [] }).missing).toEqual(['vm', 'nic', 'os-disk']);
  });
});

describe('safeStoredError — only safe fields of the first error are replayed', () => {
  it('keeps message/code/category/step strings and drops everything else (stack, headers, nested objects)', () => {
    expect(safeStoredError(502, { message: 'm', code: 'azure-quota', category: 'quota', step: 'create the VM', stack: 'at x', headers: { a: 1 }, extra: { n: 1 } }))
      .toEqual({ status: 502, body: { message: 'm', code: 'azure-quota', category: 'quota', step: 'create the VM' } });
  });
  it.each([[null], [undefined], ['text'], [42], [[]]])('survives a non-object body %j', (b) => {
    expect(safeStoredError(500, b).body).toEqual({});
  });
  it('drops a non-string field of the allowed names', () => {
    expect(safeStoredError(400, { message: { evil: true }, code: 5 }).body).toEqual({});
  });
});

describe('the shapes agree with the progress type', () => {
  it('a CreateProgress round-trips through JSON (it is stored in Mongo as-is)', () => {
    const p: CreateProgress = { requested: requested(), intended: [intent('vm')], verified: [{ key: 'vm', instanceId: 'g', at: 't' }], operations: [op('vm')] };
    expect(JSON.parse(JSON.stringify(p))).toEqual(p);
  });
});


describe('all actual writes fence resource absence', () => {
  it('an earlier completed delete cannot hide a later accepted create or lost response', async () => {
    const resource = intent('nic');
    const operations = [op('nic', 'delete'), { ...op('nic'), url: 'op://later' }];
    const readResource = jest.fn(async () => 'absent' as const);
    for (const later of ['InProgress', 'unreadable'] as const) {
      const ev = evidence({ 'op://delete/nic': 'Succeeded', 'op://later': later }, {}).ev;
      ev.readResource = readResource;
      expect((await resolveIntended(resource, operations, ev)).state).toBe(later === 'InProgress' ? 'pending' : 'unknown');
    }
    expect(readResource).not.toHaveBeenCalled();
  });
});
