import { OperationLostError } from './ownership-fence';
import type { ClaimView, LedgerWrite, OpRecord } from './ownership-record';
import {
  OwnershipOperationsService, THROTTLE_TRIES, isThrottledRefusal, isUnconfirmedWriteError, newOperationId, noWriteMayHaveLanded, observeVm, operationView, requestWords,
} from './ownership-operations.service';
import { OwnershipWriteAnswerError } from '../../azure/ownership-write-token';
import { DiskTagPollPendingError } from '../../azure/azure-disk.service';
import { opsFakeRepo } from './__test-support__/ops-fake-repo';

const NONCE = 'n' + 'a'.repeat(24);
const NOW = new Date('2026-10-27T12:00:00.000Z');
const w = (state: LedgerWrite['state'], over: Partial<LedgerWrite> = {}): LedgerWrite => ({ seq: 0, kind: 'vm-tags-merge', resourceId: 'r', intent: {}, state, issueBy: new Date(NOW.getTime() - 3_600_000), ...over });
const view = (op: Partial<OpRecord>, over: Partial<ClaimView> = {}): ClaimView => ({
  _id: 'id', orgId: 'orgA', accountId: 'a', gen: 1, state: 'op', azure: { resourceId: 'id', subscriptionId: 's', resourceGroup: 'rg', name: 'box' }, nonce: 'n', claimedAt: NOW, receipts: [], legacy: false,
  op: { id: 'op-1', request: 'adopt', attempt: 'att', step: 0, phase: 'children', startedAt: NOW, renewedAt: NOW, maxAgeAt: new Date(NOW.getTime() + 1_800_000), actor: 'u', target: {}, prior: { state: 'absent' }, writes: [], ...op },
  ...over,
});

describe('newOperationId — a ULID (§13.2)', () => {
  it('is 26 Crockford characters, sorts by time, and is not guessable (two ids in one millisecond differ)', () => {
    const a = newOperationId(1_700_000_000_000);
    const b = newOperationId(1_700_000_000_000);
    const later = newOperationId(1_700_000_001_000);
    expect(a).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(a).not.toBe(b);
    expect(a.slice(0, 10)).toBe(b.slice(0, 10)); // the same millisecond → the same time part
    expect(later.slice(0, 10) > a.slice(0, 10)).toBe(true);
  });
});

describe('what an error means for an operation — from the ledger, never from a message', () => {
  const answer = (a: ConstructorParameters<typeof OwnershipWriteAnswerError>[1]) => new OwnershipWriteAnswerError('x', a, 0);
  it('noWriteMayHaveLanded: only rejected and unsent entries (or none) prove nothing landed', () => {
    expect(noWriteMayHaveLanded({ writes: [] })).toBe(true);
    expect(noWriteMayHaveLanded({ writes: [w('rejected'), w('unsent')] })).toBe(true);
    for (const s of ['issuing', 'accepted', 'unknown', 'landed', 'verified', 'resolved-settled', 'unknown-abandoned'] as const) expect(noWriteMayHaveLanded({ writes: [w('rejected'), w(s)] })).toBe(false);
  });
  it('an unconfirmed write is an answered-nothing write or a still-running poller — never a refusal', () => {
    expect(isUnconfirmedWriteError(answer({ state: 'unknown', reason: 'timeout' }))).toBe(true);
    expect(isUnconfirmedWriteError(new DiskTagPollPendingError('d'))).toBe(true);
    expect(isUnconfirmedWriteError(answer({ state: 'rejected', status: 403 }))).toBe(false);
    expect(isUnconfirmedWriteError(new Error('socket hang up'))).toBe(false); // a plain error is not proof of an unanswered WRITE
    expect(isUnconfirmedWriteError(null)).toBe(false);
  });
  it('only a 408 / 429 refusal is throttled (retried); every other 4xx is a refusal of the intent', () => {
    expect(isThrottledRefusal(answer({ state: 'rejected', status: 429, throttled: true }))).toBe(true);
    expect(isThrottledRefusal(answer({ state: 'rejected', status: 408, throttled: true }))).toBe(true);
    expect(isThrottledRefusal(answer({ state: 'rejected', status: 403 }))).toBe(false);
    expect(isThrottledRefusal(answer({ state: 'unknown', reason: 'timeout' }))).toBe(false);
    expect(isThrottledRefusal(new Error('429'))).toBe(false);
  });
  it('requestWords names the three requests in plain words', () => {
    expect([requestWords('adopt'), requestWords('release'), requestWords('readopt')]).toEqual(['adoption', 'release', 're-adopt']);
  });
});

describe('withThrottleRetry — planner rule (c): a NEW intent per try, three tries, then the last refusal', () => {
  const svc = () => new OwnershipOperationsService(opsFakeRepo().repo as never, {} as never, {} as never, {} as never, {} as never);
  const throttled = () => new OwnershipWriteAnswerError('t', { state: 'rejected', status: 429, throttled: true }, 0);
  it('returns the first success and calls once when nothing is throttled', async () => {
    const f = jest.fn().mockResolvedValue('ok');
    await expect(svc().withThrottleRetry(f)).resolves.toBe('ok');
    expect(f).toHaveBeenCalledTimes(1);
  });
  it(`retries a throttled answer up to ${THROTTLE_TRIES} tries in all, then rethrows the last one`, async () => {
    const f = jest.fn().mockRejectedValue(throttled());
    await expect(svc().withThrottleRetry(f)).rejects.toBeInstanceOf(OwnershipWriteAnswerError);
    expect(f).toHaveBeenCalledTimes(THROTTLE_TRIES);
  });
  it('never retries an unknown write, a plain refusal or another error (a retry could double a write that may have landed)', async () => {
    for (const err of [new OwnershipWriteAnswerError('u', { state: 'unknown', reason: 'timeout' }, 0), new OwnershipWriteAnswerError('r', { state: 'rejected', status: 403 }, 0), new Error('boom')]) {
      const f = jest.fn().mockRejectedValue(err);
      await expect(svc().withThrottleRetry(f)).rejects.toBe(err);
      expect(f).toHaveBeenCalledTimes(1);
    }
  });
});

describe('operationView — the box page\'s plain-words view of an unfinished operation (AC12)', () => {
  it('none for no document, a confirmed one, another organization\'s, or a document with no operation', () => {
    expect(operationView(null, 'orgA', NOW)).toBeNull();
    expect(operationView(view({}, { state: 'confirmed', op: undefined }), 'orgA', NOW)).toBeNull();
    expect(operationView(view({}), 'orgB', NOW)).toBeNull(); // another organization sees NOTHING of it
  });
  it('running while an attempt holds a live lease', () => {
    expect(operationView(view({ renewedAt: NOW }), 'orgA', NOW)).toEqual({ v: 1, operationId: 'op-1', request: 'adopt', state: 'running', phase: 'children', resolvableAt: null });
  });
  it('unfinished when the attempt ended and nothing is unconfirmed', () => {
    expect(operationView(view({ attempt: 'none' }), 'orgA', NOW)).toMatchObject({ state: 'unfinished', resolvableAt: null });
  });
  it('change-unconfirmed ("a change to this VM\'s tags is not yet confirmed") carries the earliest settle time, from the latest unknown write + 30 min', () => {
    const issueBy = new Date('2026-10-27T11:00:00.000Z');
    const v = operationView(view({ attempt: 'none', writes: [w('unknown', { issueBy })] }), 'orgA', NOW);
    expect(v).toMatchObject({ state: 'change-unconfirmed', resolvableAt: new Date(issueBy.getTime() + 1_800_000).toISOString() });
  });
  it('an accepted poller alone is unconfirmed too, with no settle time (a successor resumes it, nothing waits for a window)', () => {
    expect(operationView(view({ attempt: 'none', writes: [w('accepted', { kind: 'disk-tags' })] }), 'orgA', NOW)).toMatchObject({ state: 'change-unconfirmed', resolvableAt: null });
  });
  it('exposes no organization id, account id, tag value or credential', () => {
    const json = JSON.stringify(operationView(view({ attempt: 'none', writes: [w('unknown', { intent: { tags: [{ key: 'spotOrg', value: NONCE }] } })] }, { accountId: 'acct-secret' }), 'orgA', NOW));
    expect(json).not.toMatch(/orgA|acct-secret|nonce|spotOrg|n[a]{24}/i);
  });
});

describe('observeVm — what a fresh read shows, as SETTLE evidence (names only, never values)', () => {
  const read = (tags: Record<string, string> | null) => ({ getVmIdentityTags: jest.fn().mockResolvedValue(tags === null ? null : { azureId: 'id', tags }) });
  const obs = async (tags: Record<string, string> | null) => observeVm(read(tags) as never, {} as never, 'rg', 'box', NONCE);
  it('absent VM → resource-absent', async () => expect(await obs(null)).toMatchObject({ observed: 'resource-absent', tagNames: [] }));
  it('both canonical tags, ours → ours (with the tag NAMES)', async () => expect(await obs({ managedBy: 'spot-gatekeeper', spotOrg: NONCE, project: 'x' })).toMatchObject({ observed: 'ours', tagNames: ['managedBy', 'spotOrg'] }));
  it('no ownership tag at all (or only blank ones) → unmanaged', async () => {
    expect((await obs({ project: 'x' })).observed).toBe('unmanaged');
    expect((await obs({ managedBy: '  ', SpotOrg: '' })).observed).toBe('unmanaged');
  });
  it.each([
    ['another org\'s nonce', { managedBy: 'spot-gatekeeper', spotOrg: 'n' + 'b'.repeat(24) }],
    ['a stray alias holding another value', { managedBy: 'spot-gatekeeper', spotOrg: NONCE, SpotOrg: 'n' + 'b'.repeat(24) }],
    ['another tool\'s managedBy', { managedBy: 'terraform' }],
    ['a spotOrg alone (released by us, or stripped)', { spotOrg: NONCE }],
  ])('%s → other-owner (never ours)', async (_n, tags) => expect((await obs(tags)).observed).toBe('other-owner'));
  it('never returns a tag value', async () => expect(JSON.stringify(await obs({ managedBy: 'spot-gatekeeper', spotOrg: NONCE }))).not.toContain(NONCE));
});

describe('settleFailure — the dispositions (the ledger decides)', () => {
  const policy = { failablePhases: ['accepted', 'admitted'] as never, failureFact: (r: string) => ({ actorUserId: 'u', action: 'adopt-refused', detail: r, vmAzureId: 'id' }) };
  const setup = async (phase: string, writes: LedgerWrite[] = []) => {
    const doc = { _id: 'id', orgId: 'orgA', accountId: 'a', state: 'op', gen: 1, nonce: 'att', claimedAt: NOW, receipts: [], azure: { resourceId: 'id', subscriptionId: 's', resourceGroup: 'rg', name: 'box' },
      op: { id: 'op-1', request: 'adopt', attempt: 'att', step: 0, phase, startedAt: NOW, renewedAt: NOW, maxAgeAt: new Date(NOW.getTime() + 1_800_000), actor: 'u', target: {}, prior: { state: 'absent' }, writes } };
    const reg = opsFakeRepo(doc);
    const audit = { append: jest.fn(), prepare: jest.fn() };
    const svc = new OwnershipOperationsService(reg.repo as never, {} as never, {} as never, audit as never, {} as never);
    svc.renewEveryMs = 3_600_000;
    const r = await svc.repo.get('id');
    const { OperationHandle } = await import('./ownership-operations.service');
    const { ledgerToken, sessionOf } = await import('./ownership-ledger');
    const session = sessionOf(r!);
    const h = new OperationHandle({ userId: 'u', orgId: 'orgA', role: 'org-admin', subtreeIds: ['orgA'] }, r!.azure, 'id', false, session, ledgerToken(reg.repo as never, session), r!.op!, { wallNow: () => NOW.getTime(), monoNow: () => 0 });
    return { svc, reg, audit, h };
  };
  it('an error with no write on the ledger, in a failable phase → the failed edge, ORIGINAL error rethrown', async () => {
    const { svc, reg, h } = await setup('admitted');
    const boom = new Error('boom');
    await expect(svc.settleFailure(h, boom, policy)).rejects.toBe(boom);
    expect(reg.doc()).toBeNull(); // prior "absent": removed
    expect(reg.log.some((l) => l.startsWith('fail:'))).toBe(true);
  });
  it('the same error AFTER a write landed → the operation stays, the attempt ends so a retry resumes at once', async () => {
    const { svc, reg, h } = await setup('admitted', [w('landed')]);
    const boom = new Error('boom');
    await expect(svc.settleFailure(h, boom, policy)).rejects.toBe(boom);
    expect(reg.doc()).toMatchObject({ state: 'op', op: { attempt: 'none' } });
  });
  it('the same error in a phase that is no longer failable → the operation stays (attempt ended)', async () => {
    const { svc, reg, h } = await setup('children');
    await expect(svc.settleFailure(h, new Error('boom'), policy)).rejects.toThrow('boom');
    expect(reg.doc()).toMatchObject({ state: 'op', op: { attempt: 'none', phase: 'children' } });
  });
  it('OperationLostError → 409, nothing written', async () => {
    const { svc, reg, h } = await setup('admitted');
    await expect(svc.settleFailure(h, new OperationLostError(h.key), policy)).rejects.toMatchObject({ status: 409 });
    expect(reg.doc()).toMatchObject({ state: 'op', op: { attempt: 'att' } });
  });
  it('a rejected (answered) write with only rejected entries is failable: no write landed', async () => {
    const { svc, reg, h } = await setup('admitted', [w('rejected')]);
    await expect(svc.settleFailure(h, new OwnershipWriteAnswerError('r', { state: 'rejected', status: 403 }, 0), policy)).rejects.toBeInstanceOf(OwnershipWriteAnswerError);
    expect(reg.doc()).toBeNull();
  });
});
