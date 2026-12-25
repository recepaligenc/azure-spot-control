import {
  BOX_TEMPLATE_ERROR_CODES,
  type StartAgainPrefillV1,
  type BoxTemplateErrorCodeV1,
  type BoxTemplateReferenceV1,
  type BoxTemplateV1,
  type CreateAttemptNoneMarkerV1,
  type CreateAttemptStateV1,
  type CreateAttemptStatusV1,
  type CreateBoxRequestV1,
  type CreateBoxTemplateRequestV1,
  type DeleteBoxInputV1,
  type RenameBoxTemplateRequestV1,
  type TemplateSettingV1,
} from '@idlezero/contracts';

const known = <T>(value: T): TemplateSettingV1<T> => ({ kind: 'known', value });

/** Exhaustive over the state union: adding a member without an arm here fails the type check. */
function describeState(s: CreateAttemptStateV1): string {
  switch (s) {
    case 'pending': case 'timed-out': return 'open';
    case 'compensation-unresolved': case 'reaped-unresolved': case 'landed-incomplete': return 'unresolved';
    case 'succeeded': case 'deleted': return 'terminal';
    case 'failed-safely': return 'journal-ends';
  }
}

const sample: BoxTemplateV1 = {
  id: 'tpl-1',
  versionId: 'v-1',
  name: 'dev-box-1',
  createdAt: '2026-10-27T10:00:00.000Z',
  createdBy: { userId: 'u1', label: 'Ada' },
  source: { boxId: 'b1', boxName: 'dev-box', kind: 'real', azureId: '/subscriptions/s/vm', vmId: 'vm-guid', deleteOperationIds: ['op1'] },
  settings: {
    accountId: known('acc1'), region: known('eastus'), size: known('Standard_D2as_v5'), priority: known('spot'),
    maxPrice: known(-1), project: known(null), osDiskGb: known(64), publicIp: known(true),
    dataDisk: known({ kind: 'kept', diskId: '/subscriptions/s/disks/d', instanceId: 'inst', sizeGb: 128, sku: 'Premium_LRS' }),
    sshKey: { kind: 'unknown', reason: 'key was removed from the org' },
    schedule: known({ enabled: true, openUk: '09:00', closeUk: '17:00', days: [1, 2, 3, 4, 5] }),
  },
  os: { image: 'ubuntu-22.04', version: 'latest-at-create' },
  reference: { kind: 'kept', state: 'reserved', holdId: 'h1' },
};

describe('box-templates contracts', () => {
  it('round-trips a sample template through JSON with Known and Unknown settings intact', () => {
    const back = JSON.parse(JSON.stringify(sample)) as BoxTemplateV1;
    expect(back).toEqual(sample);
    expect(back.settings.sshKey).toEqual({ kind: 'unknown', reason: 'key was removed from the org' });
    expect(back.settings.region.kind).toBe('known');
  });

  it('narrows a setting by its kind', () => {
    const s: TemplateSettingV1<string> = sample.settings.region;
    expect(s.kind === 'known' ? s.value : s.reason).toBe('eastus');
  });

  it('keeps reference holdId / consumedBy optional and state a closed union', () => {
    const states: BoxTemplateReferenceV1['state'][] = ['available', 'reserved', 'consumed', 'gone'];
    const refs: BoxTemplateReferenceV1[] = states.map((state) => ({ kind: 'kept', state }));
    expect(refs.map((r) => r.state)).toEqual(['available', 'reserved', 'consumed', 'gone']);
  });

  it('lists exactly the thirteen error codes (8 of the design + 5 raised by the api)', () => {
    const codes: readonly BoxTemplateErrorCodeV1[] = BOX_TEMPLATE_ERROR_CODES;
    expect([...codes].sort()).toEqual([
      'CREATE_DELETED', 'CREATE_IN_PROGRESS', 'CREATE_LANDED_INCOMPLETE', 'CREATE_REAPED', 'CREATE_UNRESOLVED',
      'DISK_HELD', 'DISK_REPLACED', 'TEMPLATE_REFERENCE_CONSUMED',
      'CREATE_FAILED_SAFELY', // create-attempt.ts: a stored failed-safely attempt replays its safe error
      'REQUEST_ID_REUSED', // create-attempt.ts decideReplay + box-templates.service.ts save: same id, different payload
      'TEMPLATE_HAS_NO_KEPT_DISK', // kept-disk-reservation.service.ts assertTemplateAllowsDisk: template has no kept reference
      'TEMPLATE_NAME_TAKEN', // box-templates.service.ts save/rename: name already used in the org
      'TEMPLATE_VERSION_MISMATCH', // kept-disk-reservation.service.ts assertTemplateAllowsDisk: stale versionId
    ].sort());
    expect(codes).toHaveLength(13);
  });

  it('StartAgainPrefillV1 carries the template and the kept-disk read, and round-trips', () => {
    const p: StartAgainPrefillV1 = {
      template: sample,
      keptDisk: { state: 'held', reason: 'in use', disk: null, heldBy: { purpose: 'create', since: '2026-10-27T00:00:00Z' } },
    };
    expect(JSON.parse(JSON.stringify(p))).toEqual(p);
    const none: StartAgainPrefillV1 = { template: sample, keptDisk: null };
    expect(none.keptDisk).toBeNull();
  });

  it('covers every create-attempt state, including failed-safely, and round-trips a status', () => {
    const states: CreateAttemptStateV1[] = [
      'pending', 'timed-out', 'compensation-unresolved', 'landed-incomplete', 'succeeded', 'deleted', 'reaped-unresolved', 'failed-safely',
    ];
    expect(states.map(describeState)).toHaveLength(8);
    const status: CreateAttemptStatusV1 = {
      requestId: 'r1', state: 'compensation-unresolved', boxId: null,
      leftovers: [{ kind: 'data-disk', id: 'd1', name: 'disk', status: 'unknown' }],
    };
    expect(JSON.parse(JSON.stringify(status))).toEqual(status);
  });

  it('marks pre-reservation rejections with attempt: none', () => {
    const m: CreateAttemptNoneMarkerV1 = { attempt: 'none' };
    expect(m.attempt).toBe('none');
  });

  it('keeps every new field on existing contracts optional (old callers still type-check)', () => {
    const oldCreate: CreateBoxRequestV1 = { name: 'a', accountId: 'x', region: 'eastus', size: 'Standard_D2as_v5' };
    const newCreate: CreateBoxRequestV1 = { ...oldCreate, requestId: 'r1', fromTemplate: { templateId: 't', versionId: 'v' } };
    const oldDelete: DeleteBoxInputV1 = { dataDisks: 'keep' };
    const empty: DeleteBoxInputV1 = {};
    const newDelete: DeleteBoxInputV1 = { dataDisks: 'delete', templateReceipt: { templateId: 't' }, dataDiskIds: [{ id: 'd', instanceId: 'i' }] };
    expect([oldCreate.requestId, oldDelete.dataDiskIds, empty.templateReceipt]).toEqual([undefined, undefined, undefined]);
    expect(newCreate.fromTemplate?.versionId).toBe('v');
    expect(newDelete.dataDiskIds).toHaveLength(1);
  });

  it('accepts the save and rename request shapes', () => {
    const save: CreateBoxTemplateRequestV1 = { boxId: 'b', name: 'n', requestId: 'r', dataDiskChoice: 'keep', sshKey: { kind: 'saved', keyId: 'k' } };
    const none: CreateBoxTemplateRequestV1 = { ...save, dataDiskChoice: 'none', sshKey: { kind: 'none' } };
    const rename: RenameBoxTemplateRequestV1 = { name: 'n2' };
    expect([save.dataDiskChoice, none.sshKey.kind, rename.name]).toEqual(['keep', 'none', 'n2']);
  });
});
