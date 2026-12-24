import { auditToCsv, stopCauseProvenance, type AuditEntry } from '../../../../contracts/src';

const proof = { action: 'stop-cause-corrected', stopRevisionId: 'a'.repeat(64), stopGroupId: 'b'.repeat(64),
  stopDigest: 'c'.repeat(64), stopClass: 'evicted', stopState: 'final', stopRetired: false };
it('requires complete durable provenance and never promotes historical eviction/recovery reports', () => {
  expect(stopCauseProvenance(proof)).toMatchObject({ status: 'durable', classification: 'evicted', retired: false });
  expect(stopCauseProvenance({ ...proof, stopDigest: undefined })).toEqual({ status: 'legacy' });
  expect(stopCauseProvenance({ ...proof, stopClass: 'arbitrary-secret-detail' })).toEqual({ status: 'legacy' });
  expect(stopCauseProvenance({ ...proof, stopRecoveredAt: 'invalid' })).toEqual({ status: 'legacy' });
  expect(stopCauseProvenance({ ...proof, action: 'evicted' })).toEqual({ status: 'legacy' });
  expect(stopCauseProvenance({ action: 'recovered' })).toEqual({ status: 'legacy' });
  expect(stopCauseProvenance({ action: 'budget-over' })).toBeUndefined();
});
it('serializes the actual recovery class and revision identity without provider payload', () => {
  expect(stopCauseProvenance({ ...proof, stopClass: 'interrupted', stopRecoveredAt: new Date('2026-11-01T00:01:00Z') }))
    .toEqual({ status: 'durable', revisionId: proof.stopRevisionId, groupId: proof.stopGroupId,
      classification: 'interrupted', state: 'final', retired: false, recoveredAt: '2026-11-01T00:01:00.000Z' });
});
it('adds typed provenance to CSV while preserving the legacy columns and formula protection', () => {
  const row: AuditEntry = { id: 'a', actor: 'system', action: 'stop-cause-corrected', detail: '=unsafe', createdAt: '2026-11-01T00:00:00Z',
    stopCause: stopCauseProvenance(proof) };
  const csv = auditToCsv([row, { ...row, id: 'old', stopCause: { status: 'legacy' } }]);
  expect(csv.split('\r\n')[0]).toBe('id,createdAt,actor,action,detail,vmId,causeProvenance,causeRevision,causeClass,causeState,causeRetired');
  expect(csv).toContain("'=unsafe"); expect(csv).toContain(',durable,' + proof.stopRevisionId + ',evicted,final,false');
  expect(csv).toContain(',legacy,,,,');
  expect(auditToCsv([{ ...row, stopCause: undefined }]).split('\r\n')[0]).toBe('id,createdAt,actor,action,detail,vmId');
});
