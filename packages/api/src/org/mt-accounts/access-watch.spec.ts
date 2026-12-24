/** D2 = SELF (2026-09-19): what counts as a definitive reading, and what counts as a change worth telling the customer. */
import { describeAccessChanges, foldAccess, readAccess } from './access-watch';

const T = new Date('2026-09-19T10:00:00Z');

describe('readAccess — only what Azure definitively said', () => {
  it('reads sign-in, the machine list and each write bundle from the recheck markers', () => {
    const r = readAccess({ lastTokenOkAt: T, lastRoleOkAt: T, writeCheckAt: { power: T }, writeCheckDenied: { 'run-command': T } });
    expect(r).toEqual({ 'sign-in': 'ok', 'machine-list': 'ok', 'write:power': 'ok', 'write:run-command': 'refused', 'write:create': null });
  });

  it('a TRANSIENT machine-list failure is not a refusal — the last known answer stands', () => {
    expect(readAccess({ lastRoleOkAt: T, lastRoleErrorCategory: 'transient' })['machine-list']).toBe('ok');
    expect(readAccess({ lastRoleErrorCategory: 'transient' })['machine-list']).toBeNull();
    expect(readAccess({ lastRoleOkAt: T, lastRoleErrorCategory: 'forbidden' })['machine-list']).toBe('refused');
    expect(readAccess({ lastRoleErrorCategory: 'unauthorized' })['machine-list']).toBe('refused');
  });

  /**
   * 2026-09-22 — the sign-in dimension had no such rule: ANY stored error read as a refusal, so one timeout reached the
   * customer as "sign-in no longer permitted". Only a refusal Azure itself gave counts.
   */
  it('a sign-in failure is a refusal ONLY when Azure refused the credential; a transient or legacy one is unknown', () => {
    expect(readAccess({ lastTokenOkAt: T, lastError: 'Azure credentials are invalid or expired', lastErrorCategory: 'auth_failed' })['sign-in']).toBe('refused');
    expect(readAccess({ lastTokenOkAt: T, lastError: 'Could not reach Azure (network/timeout)', lastErrorCategory: 'transient' })['sign-in']).toBeNull();
    expect(readAccess({ lastTokenOkAt: T, lastError: 'written before the category existed' })['sign-in']).toBeNull();
    // …so a timeout after a good sign-in reports NOTHING: the recorded `ok` stands.
    const { changes } = foldAccess({ 'sign-in': 'ok' }, readAccess({ lastTokenOkAt: T, lastError: 'Could not reach Azure (network/timeout)', lastErrorCategory: 'transient' }));
    expect(changes).toEqual([]);
  });

  it('never probed → every dimension unknown', () => {
    expect(Object.values(readAccess({})).every((v) => v === null)).toBe(true);
  });
});

describe('foldAccess — report a change, never a first reading or an unknown', () => {
  const allOk = readAccess({ lastTokenOkAt: T, lastRoleOkAt: T, writeCheckAt: { power: T, 'run-command': T, create: T } });

  it('the FIRST reading is recorded and not reported (its earlier state is unknown)', () => {
    const { next, changes } = foldAccess({}, allOk);
    expect(changes).toEqual([]);
    expect(next['write:power']).toBe('ok');
  });

  it('a permission the customer removed is reported once, as ok → refused', () => {
    const recorded = foldAccess({}, allOk).next;
    const { next, changes } = foldAccess(recorded, { ...allOk, 'write:power': 'refused' });
    expect(changes).toEqual([{ dimension: 'write:power', from: 'ok', to: 'refused' }]);
    expect(foldAccess(next, { ...allOk, 'write:power': 'refused' }).changes).toEqual([]); // not again next pass
  });

  it('an UNKNOWN reading keeps what was recorded — a timeout is never reported as a loss', () => {
    const recorded = foldAccess({}, allOk).next;
    const unknown = { ...allOk, 'write:power': null, 'sign-in': null };
    const { next, changes } = foldAccess(recorded, unknown);
    expect(changes).toEqual([]);
    expect(next['write:power']).toBe('ok');
    // …and a real loss after an unknown is still a change from the last DEFINITIVE value
    expect(foldAccess(next, { ...allOk, 'write:power': 'refused' }).changes).toHaveLength(1);
  });

  it('access coming back is reported too', () => {
    const { changes } = foldAccess({ 'sign-in': 'refused' }, { ...allOk });
    expect(changes).toEqual([{ dimension: 'sign-in', from: 'refused', to: 'ok' }]);
  });
});

describe('describeAccessChanges — one plain sentence', () => {
  it('names the account, what stopped and what came back', () => {
    expect(describeAccessChanges('acme-prod', [
      { dimension: 'write:power', from: 'ok', to: 'refused' },
      { dimension: 'sign-in', from: 'refused', to: 'ok' },
    ])).toBe('acme-prod: Azure access changed — no longer permitted: starting and stopping machines; working again: sign-in');
  });
});
