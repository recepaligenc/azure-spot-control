import { OperationLostError } from './ownership-fence';
import { QUIET_WINDOW_MS } from './ownership-record';
import {
  AttemptEndedError, ISSUE_WINDOW_MS, IntentTicket, LedgerReadBackError, LedgerResolveRefusedError, LedgerToken, LedgerTransitionError,
  QuietWindowNotElapsedError, appendIntentStage, classifyHttpStatus, classifyThrownError, ledgerEdgeAllowed, ledgerToken,
  mayIssue, recordAccepted, recordAnswer, recordIntent, recordUnsent, recordVerified, resolveUnknownAfterQuietWindow,
  sessionOf, tagIntent, ticketFromEntry, updateEntryStage, withinIssueWindow,
  type LedgerClocks, type WriteAnswer,
} from './ownership-ledger';
import { fakeLedgerRegistry } from './__test-support__/ledger-fake-registry';

const INTENT = { kind: 'vm-tags-merge', resourceId: '/subscriptions/s1/resourcegroups/rg/providers/microsoft.compute/virtualmachines/box', intent: tagIntent('Merge', { managedBy: 'spot-gatekeeper' }) } as const;

/** Clocks the test moves by hand. */
function clocks(wall = 1_000_000, mono = 5_000): LedgerClocks & { wall: number; mono: number } {
  const c = { wall, mono, wallNow: () => c.wall, monoNow: () => c.mono };
  return c;
}

describe('classifyHttpStatus — what an answer proves (every status class)', () => {
  it.each([200, 201, 202, 204, 299])('%i → landed', (s) => expect(classifyHttpStatus(s)).toEqual({ state: 'landed', status: s }));
  it.each([400, 401, 403, 404, 409, 412, 422, 499])('%i → rejected, not throttled', (s) => expect(classifyHttpStatus(s)).toEqual({ state: 'rejected', status: s }));
  it.each([408, 429])('%i → rejected AND throttled (the operation retries the write)', (s) => expect(classifyHttpStatus(s)).toEqual({ state: 'rejected', status: s, throttled: true }));
  it.each([500, 502, 503, 504, 599])('%i → unknown (ARM may have processed it)', (s) => expect(classifyHttpStatus(s)).toEqual({ state: 'unknown', reason: 'http-5xx', status: s }));
  it.each([100, 101, 199, 300, 301, 302, 304, 399])('%i → unknown (an answer we cannot interpret proves nothing)', (s) => expect(classifyHttpStatus(s)).toMatchObject({ state: 'unknown', reason: 'unexpected-status' }));
  it.each([0, -1, 99, 600, 1000, NaN, Infinity, 200.5])('hostile status %p → unknown, never landed or rejected', (s) => expect(classifyHttpStatus(s)).toEqual({ state: 'unknown', reason: 'unexpected-status' }));
});

describe('classifyThrownError — a request with no answer is unknown', () => {
  it('an error carrying a status IS that answer (the SDK RestError)', () => {
    expect(classifyThrownError({ name: 'RestError', statusCode: 403 })).toEqual({ state: 'rejected', status: 403 });
    expect(classifyThrownError({ name: 'RestError', statusCode: 429 })).toEqual({ state: 'rejected', status: 429, throttled: true });
    expect(classifyThrownError({ statusCode: 503 })).toEqual({ state: 'unknown', reason: 'http-5xx', status: 503 });
    expect(classifyThrownError({ status: 409 })).toEqual({ state: 'rejected', status: 409 });
  });
  it('a 2xx carried on an error (a response that arrived but could not be parsed) is still a 2xx answer', () => {
    expect(classifyThrownError({ name: 'RestError', statusCode: 200 })).toEqual({ state: 'landed', status: 200 });
  });
  it('a timeout is unknown/timeout (AbortSignal.timeout → TimeoutError; socket codes)', () => {
    expect(classifyThrownError({ name: 'TimeoutError' })).toEqual({ state: 'unknown', reason: 'timeout' });
    expect(classifyThrownError({ code: 'ETIMEDOUT' })).toEqual({ state: 'unknown', reason: 'timeout' });
  });
  it('an abort is unknown/abort', () => {
    expect(classifyThrownError({ name: 'AbortError' })).toEqual({ state: 'unknown', reason: 'abort' });
    expect(classifyThrownError({ code: 'ABORT_ERR' })).toEqual({ state: 'unknown', reason: 'abort' });
  });
  it.each([
    ['a network failure', new TypeError('fetch failed')],
    ['a plain Error', new Error('socket hang up')],
    ['null', null],
    ['undefined', undefined],
    ['a string', 'boom'],
    ['an object with a non-numeric status', { statusCode: '500' }],
    ['an object with an out-of-range status', { statusCode: 9999 }],
  ])('%s → unknown/network (never rejected: a write that may have landed is not "refused")', (_n, err) => {
    expect(classifyThrownError(err)).toEqual({ state: 'unknown', reason: 'network' });
  });
});

describe('the clock rule — BOTH clocks before issueBy', () => {
  const issueBy = new Date(1_010_000); // wall
  const t = { issueBy, monoDeadline: 15_000 };
  it('both before the deadline → may issue', () => expect(withinIssueWindow(t, clocks(1_000_000, 5_000))).toBe(true));
  it('exactly AT the deadline → refused (strict), on either clock', () => {
    expect(withinIssueWindow(t, clocks(1_010_000, 5_000))).toBe(false);
    expect(withinIssueWindow(t, clocks(1_000_000, 15_000))).toBe(false);
  });
  it('a STALLED monotonic clock (process suspended) with a wall clock that moved on → the wall check refuses', () => {
    expect(withinIssueWindow(t, clocks(1_011_000, 5_001))).toBe(false);
  });
  it('a STEPPED-BACK wall clock with a monotonic clock that moved on → the monotonic check refuses', () => {
    expect(withinIssueWindow(t, clocks(990_000, 16_000))).toBe(false);
  });
  it('a wall clock stepped FORWARD past the deadline refuses even though little real time passed', () => {
    expect(withinIssueWindow(t, clocks(2_000_000, 5_100))).toBe(false);
  });
  it('mayIssue is the same rule', () => expect(mayIssue(t, clocks(1_000_000, 5_000))).toBe(true));
});

describe('the edges of a ledger entry', () => {
  it.each([
    ['issuing', 'unsent'], ['issuing', 'accepted'], ['issuing', 'landed'], ['issuing', 'rejected'], ['issuing', 'unknown'], ['issuing', 'resolved-settled'],
    ['accepted', 'landed'], ['accepted', 'rejected'], ['landed', 'verified'], ['unknown', 'resolved-settled'],
  ] as const)('%s → %s is allowed', (a, b) => expect(ledgerEdgeAllowed(a, b)).toBe(true));
  it.each([
    ['accepted', 'unknown'], ['accepted', 'unsent'], ['landed', 'rejected'], ['verified', 'landed'], ['unsent', 'landed'],
    ['rejected', 'landed'], ['issuing', 'verified'], ['accepted', 'resolved-settled'], ['unknown', 'landed'], ['resolved-settled', 'landed'],
  ] as const)('%s → %s is not an edge', (a, b) => expect(ledgerEdgeAllowed(a, b)).toBe(false));
});

describe('the pipelines — caller values are never evaluated', () => {
  it('the intent stage takes its deadline from server time and its sequence from the array length', () => {
    const stage = JSON.stringify(appendIntentStage(INTENT));
    expect(stage).toContain('"$$NOW"');
    expect(stage).toContain(String(ISSUE_WINDOW_MS));
    expect(stage).toContain('"$size"');
  });
  it('a hostile intent value ("$op.id", "$$ROOT") is wrapped in $literal and cannot be read as a field path', () => {
    const stage = appendIntentStage({ ...INTENT, intent: tagIntent('Merge', { evil: '$op.id', '$where': '$$ROOT' }) }) as { $set: Record<string, unknown> };
    const json = JSON.stringify(stage);
    const literalAt = json.indexOf('"$literal"');
    expect(literalAt).toBeGreaterThan(-1);
    // every occurrence of the hostile text sits AFTER the first $literal, inside it
    for (const hostile of ['"$op.id"', '"$$ROOT"']) expect(json.indexOf(hostile)).toBeGreaterThan(literalAt);
  });
  it('tagIntent stores tags as {key,value} PAIRS, so a tag name with a dot or a leading $ is a value, never a field name', () => {
    expect(tagIntent('Merge', { 'a.b': '1', $c: '2' })).toEqual({ operation: 'Merge', tags: [{ key: 'a.b', value: '1' }, { key: '$c', value: '2' }] });
  });
  it('undefined fields are removed rather than stored as null', () => {
    const stage = appendIntentStage({ ...INTENT, bodyHash: undefined }) as { $set: { 'op.writes': { $concatArrays: Array<Array<{ $mergeObjects: Array<{ $literal: Record<string, unknown> }> }>> } } };
    const literal = stage.$set['op.writes'].$concatArrays[1][0].$mergeObjects[0].$literal;
    expect('bodyHash' in literal).toBe(false); // an undefined key would be stored as null by the driver
  });
  it('updateEntryStage touches only the named seq (every other entry is returned as it is)', () => {
    const s = updateEntryStage(3, { state: 'unsent' }) as { $set: { 'op.writes': { $map: { in: { $cond: unknown[] } } } } };
    expect(s.$set['op.writes'].$map.in.$cond[2]).toBe('$$w');
    expect(JSON.stringify(s.$set['op.writes'].$map.in.$cond[0])).toBe('{"$eq":["$$w.seq",3]}');
  });
});

describe('recordIntent', () => {
  it('appends one issuing entry through ONE fenced step, reads issueBy BACK from the document, and returns a ticket', async () => {
    const reg = fakeLedgerRegistry({ attempt: 'att-1', step: 4 });
    const c = clocks();
    const t = await recordIntent(reg.repo, reg.session, INTENT, c);
    expect(reg.steps).toHaveLength(1);
    expect(reg.steps[0].key).toEqual({ id: reg.doc._id, orgId: 'orgA', opId: 'op-1', attempt: 'att-1', step: 4 });
    expect(reg.session.step).toBe(5);
    expect(t).toBeInstanceOf(IntentTicket);
    expect(t).toMatchObject({ opId: 'op-1', attempt: 'att-1', seq: 0, kind: 'vm-tags-merge', resourceId: INTENT.resourceId, state: 'issuing' });
    // issueBy is the SERVER's value (now + 10 s), not anything the application computed
    expect(t.issueBy).toEqual(new Date(reg.now.value.getTime() + ISSUE_WINDOW_MS));
    expect(reg.entries()[0]).toMatchObject({ seq: 0, state: 'issuing', kind: 'vm-tags-merge', intent: { operation: 'Merge', tags: [{ key: 'managedBy', value: 'spot-gatekeeper' }] } });
  });
  it('captures the monotonic reading BEFORE the step, so the step\'s own duration shortens the window', async () => {
    const reg = fakeLedgerRegistry();
    const c = clocks(1_000_000, 5_000);
    const orig = reg.repo.fencedStep.bind(reg.repo);
    (reg.repo as { fencedStep: unknown }).fencedStep = async (...a: Parameters<typeof orig>) => { c.mono += 4_000; return orig(...a); }; // a slow transaction
    const t = await recordIntent(reg.repo, reg.session, INTENT, c);
    expect(t.monoDeadline).toBe(5_000 + ISSUE_WINDOW_MS);
    expect(t.mayIssue(clocks(1_000_000, 5_000 + 4_000))).toBe(true);
    expect(t.mayIssue(clocks(1_000_000, 5_000 + ISSUE_WINDOW_MS))).toBe(false);
  });
  it('seq follows the array: the second intent is #1', async () => {
    const reg = fakeLedgerRegistry();
    await recordIntent(reg.repo, reg.session, INTENT);
    const t2 = await recordIntent(reg.repo, reg.session, { ...INTENT, kind: 'disk-tags', resourceId: 'disk-1', intent: tagIntent('Update', {}) });
    expect(t2.seq).toBe(1);
    expect(reg.session.step).toBe(2);
  });
  it('another attempt owns the operation (the fence matches nothing) → OperationLostError, and no ticket', async () => {
    const reg = fakeLedgerRegistry({ attempt: 'att-2' }); // the document moved on
    await expect(recordIntent(reg.repo, { ...reg.session, attempt: 'att-1' }, INTENT)).rejects.toBeInstanceOf(OperationLostError);
    expect(reg.entries()).toHaveLength(0);
  });
  it.each([
    ['an unknown kind', { ...INTENT, kind: 'nic-tags' }],
    ['an empty resourceId', { ...INTENT, resourceId: '' }],
    ['an array intent', { ...INTENT, intent: [] }],
    ['a null intent', { ...INTENT, intent: null }],
    ['an empty bodyHash', { ...INTENT, bodyHash: '' }],
  ])('refuses %s before any step runs', async (_n, bad) => {
    const reg = fakeLedgerRegistry();
    await expect(recordIntent(reg.repo, reg.session, bad as never)).rejects.toThrow();
    expect(reg.steps).toHaveLength(0);
  });
  it('a read-back that does not show the appended entry is refused, never trusted', async () => {
    const reg = fakeLedgerRegistry();
    (reg.repo as { get: unknown }).get = async () => { const v = await fakeLedgerRegistry({ step: 1 }).repo.get('x'); return v; };
    await expect(recordIntent(reg.repo, reg.session, INTENT)).rejects.toBeInstanceOf(LedgerReadBackError);
  });
});

describe('the steps after the intent', () => {
  it('unsent: issuing → unsent, resolvedAt set, the attempt is NOT ended', async () => {
    const reg = fakeLedgerRegistry();
    const t = await recordIntent(reg.repo, reg.session, INTENT);
    await recordUnsent(reg.repo, reg.session, t);
    expect(reg.entries()[0]).toMatchObject({ state: 'unsent' });
    expect(reg.entries()[0].resolvedAt).toBeInstanceOf(Date);
    expect(reg.doc.op.attempt).toBe('att-1');
    expect(t.state).toBe('unsent');
  });
  it('handOff records issuedAt without making the caller wait, and the next step queues behind it', async () => {
    const reg = fakeLedgerRegistry();
    const t = await recordIntent(reg.repo, reg.session, INTENT);
    t.handOff();
    await t.recordAnswer({ state: 'landed', status: 200 }); // queued behind the issuedAt step
    await t.issuedAtRecorded();
    const e = reg.entries()[0];
    expect(e.issuedAt).toBeInstanceOf(Date);
    expect(e.state).toBe('landed');
    expect(reg.steps).toHaveLength(3); // intent, issuedAt, answer — in that order
  });
  it('a failing issuedAt step surfaces from issuedAtRecorded() and is not lost', async () => {
    const reg = fakeLedgerRegistry();
    const t = await recordIntent(reg.repo, reg.session, INTENT);
    reg.failNextStep(new Error('db down'));
    t.handOff();
    await expect(t.issuedAtRecorded()).rejects.toThrow('db down');
  });
  it('landed → verified keeps the evidence', async () => {
    const reg = fakeLedgerRegistry();
    const t = await recordIntent(reg.repo, reg.session, INTENT);
    await t.recordAnswer({ state: 'landed', status: 200 });
    await recordVerified(reg.repo, reg.session, t, { rule: 'claimedByOrg', claimedByUs: true });
    expect(reg.entries()[0]).toMatchObject({ state: 'verified', evidence: { rule: 'claimedByOrg', claimedByUs: true }, answer: { status: 200 } });
  });
  it('rejected 429 carries throttled; rejected 403 does not', async () => {
    const reg = fakeLedgerRegistry();
    const a = await recordIntent(reg.repo, reg.session, INTENT);
    await a.recordAnswer(classifyHttpStatus(429));
    const b = await recordIntent(reg.repo, reg.session, INTENT);
    await b.recordAnswer(classifyHttpStatus(403));
    const [e0, e1] = reg.entries();
    expect(e0).toMatchObject({ state: 'rejected', throttled: true, answer: { status: 429 } });
    expect(e1).toMatchObject({ state: 'rejected', answer: { status: 403 } });
    expect(e1.throttled).toBeUndefined();
  });
  it('an UNKNOWN answer ends the attempt in the same step (attempt → none) and the session writes nothing further (OP-14)', async () => {
    const reg = fakeLedgerRegistry();
    const t = await recordIntent(reg.repo, reg.session, INTENT);
    const before = reg.steps.length;
    await t.recordAnswer({ state: 'unknown', reason: 'timeout' });
    expect(reg.steps).toHaveLength(before + 1);
    expect(reg.doc.op.attempt).toBe('none');
    expect(reg.entries()[0]).toMatchObject({ state: 'unknown', answer: { reason: 'timeout' } });
    expect(reg.entries()[0].resolvedAt).toBeUndefined();
    expect(reg.session.ended).toBe(true);
    await expect(recordIntent(reg.repo, reg.session, INTENT)).rejects.toBeInstanceOf(AttemptEndedError);
    expect(reg.steps).toHaveLength(before + 1); // no further ledger entry
  });
  it('accepted stores the serialized poller; an empty poller is refused', async () => {
    const reg = fakeLedgerRegistry();
    const t = await recordIntent(reg.repo, reg.session, { ...INTENT, kind: 'disk-tags' });
    await expect(recordAccepted(reg.repo, reg.session, t, '')).rejects.toThrow(/poller/);
    await t.recordAccepted('{"state":{"status":"running"}}');
    expect(reg.entries()[0]).toMatchObject({ state: 'accepted', poller: '{"state":{"status":"running"}}' });
    await t.recordAnswer({ state: 'landed' });
    expect(reg.entries()[0].state).toBe('landed');
  });
  it.each([
    ['unsent then landed', async (reg: ReturnType<typeof fakeLedgerRegistry>, t: IntentTicket) => { await recordUnsent(reg.repo, reg.session, t); await recordAnswer(reg.repo, reg.session, t, { state: 'landed' }); }],
    ['verified before landed', async (reg: ReturnType<typeof fakeLedgerRegistry>, t: IntentTicket) => { await recordVerified(reg.repo, reg.session, t, {}); }],
    ['accepted then unknown', async (reg: ReturnType<typeof fakeLedgerRegistry>, t: IntentTicket) => { await t.recordAccepted('p'); await recordAnswer(reg.repo, reg.session, t, { state: 'unknown', reason: 'network' }); }],
    ['an answer twice', async (reg: ReturnType<typeof fakeLedgerRegistry>, t: IntentTicket) => { await t.recordAnswer({ state: 'landed' }); await t.recordAnswer({ state: 'landed' }); }],
  ])('refuses a move the protocol does not have: %s', async (_n, run) => {
    const reg = fakeLedgerRegistry();
    const t = await recordIntent(reg.repo, reg.session, INTENT);
    await expect(run(reg, t)).rejects.toBeInstanceOf(LedgerTransitionError);
  });
  it('steps of one session run in call order even when issued concurrently', async () => {
    const reg = fakeLedgerRegistry();
    const [t1, t2] = await Promise.all([
      recordIntent(reg.repo, reg.session, INTENT),
      recordIntent(reg.repo, reg.session, { ...INTENT, kind: 'disk-tags', resourceId: 'd1', intent: {} }),
    ]);
    expect([t1.seq, t2.seq]).toEqual([0, 1]);
    expect(reg.steps.map((s) => s.key.step)).toEqual([0, 1]);
  });
});

describe('the seam — only the ledger mints a token or a ticket', () => {
  it('cannot be constructed from outside', () => {
    expect(() => new LedgerToken(Symbol('forged'), null as never)).toThrow(/only the ledger mints/);
    expect(() => new IntentTicket(Symbol('forged'), null as never, { opId: 'o', attempt: 'a', seq: 0, kind: 'vm-tags-merge', resourceId: 'r', issueBy: new Date(), monoDeadline: 0 })).toThrow(/only the ledger mints/);
  });
  it('a token records its intent through the ledger (one fenced step) and the ticket may issue before its deadline', async () => {
    const reg = fakeLedgerRegistry();
    const c = clocks(reg.now.value.getTime(), 5_000);
    const real = ledgerToken(reg.repo, reg.session, c);
    const t = await real.recordIntent(INTENT);
    expect(reg.steps).toHaveLength(1);
    expect(t.mayIssue()).toBe(true);
  });
  it('a token validates the intent it is given: an unknown write kind is refused and nothing is recorded', async () => {
    const reg = fakeLedgerRegistry();
    const real = ledgerToken(reg.repo, reg.session, clocks(reg.now.value.getTime(), 5_000));
    await expect(real.recordIntent({ ...INTENT, kind: 'nope' } as never)).rejects.toThrow(/unknown write kind/);
    expect(reg.steps).toHaveLength(0);
  });
  it('a ticket rebuilt from a stored entry cannot send (the right to send was the earlier attempt\'s)', async () => {
    const reg = fakeLedgerRegistry({ writes: [{ seq: 0, kind: 'disk-tags', resourceId: 'd1', intent: {}, state: 'accepted', poller: 'p', issueBy: new Date(reg0Now() + 10_000) }] });
    const view = (await reg.repo.get('x'))!;
    const t = ticketFromEntry(reg.repo, sessionOf(view), view.op!.writes[0]);
    expect(t.mayIssue(clocks(0, 0))).toBe(false);
    expect(t.state).toBe('accepted');
    await t.recordAnswer({ state: 'landed' });
    expect(reg.entries()[0].state).toBe('landed');
  });
});
function reg0Now(): number { return new Date('2026-10-27T10:00:00.000Z').getTime(); }

describe('resolveUnknownAfterQuietWindow — D1 = SETTLE', () => {
  const FRESH = { observed: 'ours' as const, tagNames: ['managedBy', 'spotOrg'], readAt: new Date('2026-10-27T11:00:00.000Z') };
  const issueBy = new Date('2026-10-27T09:00:00.000Z');
  const unknownEntry = (over: Record<string, unknown> = {}) => ({ seq: 0, kind: 'vm-tags-merge', resourceId: 'r', intent: {}, state: 'unknown', issueBy, ...over });
  const quietEnd = issueBy.getTime() + QUIET_WINDOW_MS;

  it('before issueBy + 30 min (SERVER clock) it is refused, the entry stays unknown, and nothing is resolved', async () => {
    const reg = fakeLedgerRegistry({ attempt: 'none', writes: [unknownEntry()], serverNow: new Date(quietEnd - 1) });
    await expect(resolveUnknownAfterQuietWindow(reg.repo, reg.session, { seq: 0, freshRead: FRESH })).rejects.toBeInstanceOf(QuietWindowNotElapsedError);
    expect(reg.entries()[0].state).toBe('unknown');
  });
  it('exactly at the end of the window it is still refused (strict)', async () => {
    const reg = fakeLedgerRegistry({ attempt: 'none', writes: [unknownEntry()], serverNow: new Date(quietEnd) });
    await expect(resolveUnknownAfterQuietWindow(reg.repo, reg.session, { seq: 0, freshRead: FRESH })).rejects.toBeInstanceOf(QuietWindowNotElapsedError);
  });
  it('after the window it settles to what Azure shows: resolved-settled with the fresh read as evidence', async () => {
    const reg = fakeLedgerRegistry({ attempt: 'none', writes: [unknownEntry()], serverNow: new Date(quietEnd + 1) });
    await resolveUnknownAfterQuietWindow(reg.repo, reg.session, { seq: 0, freshRead: FRESH });
    expect(reg.entries()[0]).toMatchObject({ state: 'resolved-settled', evidence: { observed: 'ours', tagNames: ['managedBy', 'spotOrg'] } });
    expect(reg.entries()[0].resolvedAt).toBeInstanceOf(Date);
  });
  it('a stale session (the attempt id the caller remembers) does not matter: the document\'s CURRENT fence is used, and a change in between is lost to the fence', async () => {
    const reg = fakeLedgerRegistry({ attempt: 'none', step: 7, writes: [unknownEntry()], serverNow: new Date(quietEnd + 1) });
    const s = { ...reg.session, attempt: 'old', step: 0 };
    await resolveUnknownAfterQuietWindow(reg.repo, s, { seq: 0, freshRead: FRESH });
    expect(reg.steps[0].key).toMatchObject({ attempt: 'none', step: 7 });
  });
  it('a crashed attempt\'s entry (still issuing, lease gone) is settled the same way, and only after the window', async () => {
    const early = fakeLedgerRegistry({ attempt: 'none', writes: [unknownEntry({ state: 'issuing' })], serverNow: new Date(quietEnd - 1) });
    await expect(resolveUnknownAfterQuietWindow(early.repo, early.session, { seq: 0, freshRead: FRESH })).rejects.toBeInstanceOf(QuietWindowNotElapsedError);
    expect(early.entries()[0].state).toBe('issuing');
    const late = fakeLedgerRegistry({ attempt: 'none', writes: [unknownEntry({ state: 'issuing' })], serverNow: new Date(quietEnd + 1) });
    await resolveUnknownAfterQuietWindow(late.repo, late.session, { seq: 0, freshRead: FRESH });
    expect(late.entries()[0].state).toBe('resolved-settled');
  });
  it('an ACCEPTED entry is never settled — it carries a poller and is resumed to its real outcome', async () => {
    const reg = fakeLedgerRegistry({ attempt: 'none', writes: [unknownEntry({ state: 'accepted', poller: 'p' })], serverNow: new Date(quietEnd + 1) });
    await expect(resolveUnknownAfterQuietWindow(reg.repo, reg.session, { seq: 0, freshRead: FRESH })).rejects.toThrow(/not unknown/);
  });
  it.each([
    ['an entry that is not unknown', unknownEntry({ state: 'landed' }), /not unknown/],
    ['a missing entry', unknownEntry({ seq: 5 }), /no ledger entry #0/],
  ])('refuses %s', async (_n, entry, why) => {
    const reg = fakeLedgerRegistry({ attempt: 'none', writes: [entry], serverNow: new Date(quietEnd + 1) });
    await expect(resolveUnknownAfterQuietWindow(reg.repo, reg.session, { seq: 0, freshRead: FRESH })).rejects.toThrow(why);
    expect(reg.steps).toHaveLength(0);
  });
  it('refuses while an attempt is still running (a live lease)', async () => {
    const reg = fakeLedgerRegistry({ attempt: 'att-1', renewedAt: new Date(), writes: [unknownEntry()], serverNow: new Date(quietEnd + 1) });
    // the doc's startedAt/maxAgeAt are relative to the fake's clock; make the lease demonstrably live on the real clock
    reg.doc.op.renewedAt = new Date();
    reg.doc.op.maxAgeAt = new Date(Date.now() + 10 * 60_000);
    await expect(resolveUnknownAfterQuietWindow(reg.repo, reg.session, { seq: 0, freshRead: FRESH })).rejects.toBeInstanceOf(LedgerResolveRefusedError);
  });
  it.each([
    ['no freshRead', undefined],
    ['an unknown observation', { observed: 'maybe', tagNames: [], readAt: new Date() }],
    ['tagNames not an array', { observed: 'ours', tagNames: 'x', readAt: new Date() }],
    ['readAt not a date', { observed: 'ours', tagNames: [], readAt: '2026-10-27' }],
  ])('a resolution needs a SUCCESSFUL fresh read as evidence: %s is refused', async (_n, freshRead) => {
    const reg = fakeLedgerRegistry({ attempt: 'none', writes: [unknownEntry()], serverNow: new Date(quietEnd + 1) });
    await expect(resolveUnknownAfterQuietWindow(reg.repo, reg.session, { seq: 0, freshRead: freshRead as never })).rejects.toBeInstanceOf(LedgerResolveRefusedError);
    expect(reg.steps).toHaveLength(0);
  });
});

describe('the answer type', () => {
  it('is exhaustive over landed | rejected | unknown', () => {
    const all: WriteAnswer[] = [classifyHttpStatus(200), classifyHttpStatus(404), classifyHttpStatus(500)];
    expect(all.map((a) => a.state)).toEqual(['landed', 'rejected', 'unknown']);
  });
});
