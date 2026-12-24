import {
  ProviderStepDeadline, classifyRegisterAnswer, foldProviderEvidence, mergeProviderResult, observedStateOf, parseRetryAfter, providerConfirmed,
  providerEvidenceOf, providerNeedsAction, withinProviderBudget,
} from './express-provider-registration';
import { providerUncertain } from '../../../../contracts/src/express-provider-readiness';
import { providerResultLine, type ExpressProviderJournalEntryV1, type ExpressProviderResultV1 } from '../../../../contracts/src/m7-express-connect';

const NOW = new Date('2026-10-08T10:00:00.000Z');
const SUB = 'aaaaaaaa-1111-2222-3333-444444444444';
const r = (over: Partial<ExpressProviderResultV1>): ExpressProviderResultV1 => ({
  namespace: 'Microsoft.Compute', subscriptionId: SUB, observedState: 'NotRegistered', outcome: 'not-registered',
  dispatch: 'none', observedAt: NOW.toISOString(), observedBy: 'administrator', ...over,
});

describe('observedStateOf — the hostile table: anything unreadable stays unreadable, never a guess', () => {
  it.each([
    [undefined], [null], [{}], [{ registrationState: '' }], [{ registrationState: '   ' }], [{ registrationState: 7 }],
    [{ registrationState: {} }], [{ registrationState: ['Registered'] }], [{ registrationState: 'Deleted' }], ['Registered'],
  ])('%j → unreadable', (body) => expect(observedStateOf(body)).toBe('unreadable'));

  it.each([
    ['Registered', 'Registered'], ['REGISTERED', 'Registered'], [' registering ', 'Registering'],
    ['NotRegistered', 'NotRegistered'], ['Unregistering', 'Unregistering'],
  ])('%s → %s (case is not a reason to refuse)', (value, expected) => {
    expect(observedStateOf({ registrationState: value })).toBe(expected);
  });
});

describe('parseRetryAfter — both forms, never shortened', () => {
  it('seconds become an absolute time, however long', () => {
    expect(parseRetryAfter('120', NOW)?.toISOString()).toBe('2026-10-08T10:02:00.000Z');
    expect(parseRetryAfter('86400', NOW)?.toISOString()).toBe('2026-10-09T10:00:00.000Z'); // not capped at 60 s
  });
  it('an HTTP-date is kept as that date, not turned into a few seconds', () => {
    expect(parseRetryAfter('Thu, 08 Oct 2026 11:30:00 GMT', NOW)?.toISOString()).toBe('2026-10-08T11:30:00.000Z');
  });
  it('a "safe" integer too large for a Date is no deadline, never an Invalid Date that crashes serialisation later', () => {
    expect(parseRetryAfter('9007199254740991', NOW)).toBeNull();
  });
  it.each([[null], [undefined], [''], ['  '], ['soon'], ['-5'], ['1.5']])('%j → no deadline recorded', (h) => {
    expect(parseRetryAfter(h as string | null, NOW)).toBeNull();
  });
});

describe('classifyRegisterAnswer — each answer keeps its own meaning', () => {
  it('2xx with Registering / Registered', () => {
    expect(classifyRegisterAnswer(200, { registrationState: 'Registering' }, null, NOW).outcome).toBe('registering');
    expect(classifyRegisterAnswer(200, { registrationState: 'Registered' }, null, NOW).outcome).toBe('registered');
  });
  it('2xx with nothing readable is malformed — it may still be registering, so never "not registered"', () => {
    const a = classifyRegisterAnswer(202, null, null, NOW);
    expect(a.outcome).toBe('malformed');
    expect(a.observedState).toBe('unreadable');
  });
  it('401 and 403 are refusals of different kinds', () => {
    expect(classifyRegisterAnswer(401, null, null, NOW).outcome).toBe('refused-unauthorized');
    expect(classifyRegisterAnswer(403, null, null, NOW).outcome).toBe('refused-forbidden');
  });
  it('429 and 503 carry the provider deadline unshortened', () => {
    const t = classifyRegisterAnswer(429, null, '600', NOW);
    expect(t).toMatchObject({ outcome: 'throttled' });
    expect(t.retryNotBefore?.toISOString()).toBe('2026-10-08T10:10:00.000Z');
    const u = classifyRegisterAnswer(503, null, 'Thu, 08 Oct 2026 12:00:00 GMT', NOW);
    expect(u).toMatchObject({ outcome: 'unavailable' });
    expect(u.retryNotBefore?.toISOString()).toBe('2026-10-08T12:00:00.000Z');
  });
  it('409 is a conflict, other 4xx are malformed', () => {
    expect(classifyRegisterAnswer(409, null, null, NOW).outcome).toBe('conflict');
    expect(classifyRegisterAnswer(400, null, null, NOW).outcome).toBe('malformed');
  });
});

describe('mergeProviderResult — precedence across attempts (AC5)', () => {
  it('a later transient answer never erases an unresolved 403', () => {
    const refused = mergeProviderResult(undefined, r({ outcome: 'refused-forbidden', observedState: 'unreadable', dispatch: 'sent' }));
    expect(refused.unresolvedRefusal).toBe('refused-forbidden');
    for (const outcome of ['throttled', 'unavailable', 'unknown', 'deferred', 'malformed', 'conflict'] as const) {
      const merged = mergeProviderResult(refused, r({ outcome, observedState: 'unreadable' }));
      expect(merged.unresolvedRefusal).toBe('refused-forbidden');
      expect(providerNeedsAction(merged)).toBe(true);
    }
  });

  it('a fresh Registered supersedes a refusal; the deadline stays as history and is shown nowhere', () => {
    const refused = mergeProviderResult(undefined, r({ outcome: 'refused-forbidden', retryNotBefore: '2026-10-09T00:00:00.000Z' }));
    const done = mergeProviderResult(refused, r({ outcome: 'registered', observedState: 'Registered', observedAt: '2026-10-08T10:01:00.000Z' }));
    expect(done.unresolvedRefusal).toBeNull();
    // kept (never shortened, R9: dropping it would make combining order-dependent); the line says "registered" first
    expect(done.retryNotBefore).toBe('2026-10-09T00:00:00.000Z');
    expect(providerResultLine(done)).toBe('Microsoft.Compute is registered.');
    expect(providerConfirmed(done)).toBe(true);
    expect(providerNeedsAction(done)).toBe(false);
  });

  it('keeps the LATER deadline, never the earlier', () => {
    const a = mergeProviderResult(undefined, r({ outcome: 'throttled', retryNotBefore: '2026-10-08T12:00:00.000Z' }));
    const b = mergeProviderResult(a, r({ outcome: 'throttled', retryNotBefore: '2026-10-08T10:05:00.000Z' }));
    expect(b.retryNotBefore).toBe('2026-10-08T12:00:00.000Z');
  });

  it('an unreadable status read (e.g. the app identity got 403) keeps the last valid observation as HISTORY, and the line says "status unavailable"', () => {
    const seen = mergeProviderResult(undefined, r({ outcome: 'registering', observedState: 'Registering', observedBy: 'administrator' }));
    const blind = mergeProviderResult(seen, r({ outcome: 'unavailable', observedState: 'unreadable', observedBy: 'app' }));
    expect(blind.observedState).toBe('Registering');
    expect(blind.observedBy).toBe('administrator');
    expect(providerResultLine(blind)).toBe('Microsoft.Compute: status unavailable (last seen registering).');
  });

  it('a retained Registered observation behind a later failed read is history, not current', () => {
    const seen = mergeProviderResult(undefined, r({ outcome: 'registered', observedState: 'Registered' }));
    const blind = mergeProviderResult(seen, r({ outcome: 'unavailable', observedState: 'unreadable', observedBy: 'app' }));
    expect(providerResultLine(blind)).toBe('Microsoft.Compute: status unavailable (last seen registered).');
  });

  it('a 403 refusal stays the shown diagnosis after a later lost answer (rendered sentence, not just the stored field)', () => {
    const refused = mergeProviderResult(undefined, r({ outcome: 'refused-forbidden', observedState: 'NotRegistered', dispatch: 'sent' }));
    const lost = mergeProviderResult(refused, r({ outcome: 'unknown', observedState: 'NotRegistered', dispatch: 'sent-outcome-unknown' }));
    expect(providerResultLine(lost)).toMatch(/registration was refused — the administrator may not register/);
  });

  it('a result for another subscription replaces, never merges', () => {
    const refused = mergeProviderResult(undefined, r({ outcome: 'refused-forbidden' }));
    const other = mergeProviderResult(refused, r({ subscriptionId: 'bbbbbbbb-1111-2222-3333-444444444444', outcome: 'throttled', observedAt: '2026-10-08T10:01:00.000Z' }));
    expect(other.unresolvedRefusal).toBeNull();
  });
});

describe('providerResultLine — "not registered" only from a valid NotRegistered read with no dispatch', () => {
  it('says not registered only then', () => {
    expect(providerResultLine(r({}))).toBe('Microsoft.Compute is not registered.');
  });
  it.each([
    [{ dispatch: 'sent-outcome-unknown' as const, outcome: 'unknown' as const }, /outcome is unknown/],
    [{ observedState: 'unreadable' as const, outcome: 'unavailable' as const }, /status unavailable/],
    [{ observedState: 'unreadable' as const, outcome: 'malformed' as const }, /status unavailable/],
    [{ outcome: 'deferred' as const }, /postponed/],
    [{ outcome: 'throttled' as const, retryNotBefore: '2026-10-08T12:00:00.000Z' }, /postponed until 2026-10-08T12:00/],
    [{ outcome: 'registering' as const, observedState: 'Registering' as const }, /is registering/],
    [{ outcome: 'refused-forbidden' as const, observedState: 'unreadable' as const }, /may not register/],
    [{ outcome: 'refused-unauthorized' as const, observedState: 'unreadable' as const }, /sign-in expired/],
    [{ observedState: 'Unregistering' as const, outcome: 'unknown' as const, dispatch: 'none' as const }, /^Microsoft\.Compute is being unregistered by someone in Azure; it was left alone\.$/],
    [{ observedState: 'unreadable' as const, outcome: 'refused-unauthorized' as const, dispatch: 'none' as const }, /sign-in expired before registration/],
    [{ observedState: 'NotRegistered' as const, outcome: 'unknown' as const, dispatch: 'none' as const }, /status unavailable/],
  ])('%j', (over, line) => {
    const text = providerResultLine(r(over));
    expect(text).toMatch(line);
    expect(text).not.toMatch(/is not registered/);
  });
});

describe('providerResultLine — "sent" wording only with dispatch evidence', () => {
  it.each(['registered', 'registering', 'refused-unauthorized', 'refused-forbidden', 'throttled', 'unavailable', 'conflict', 'malformed', 'deferred', 'unknown', 'not-registered'] as const)(
    'outcome %s with dispatch none never says the request was sent', (outcome) => {
      for (const observedState of ['NotRegistered', 'Registering', 'Unregistering', 'unreadable'] as const) {
        expect(providerResultLine(r({ outcome, observedState, dispatch: 'none' }))).not.toMatch(/was sent/);
      }
    });
});

describe('build review R6A1-B2 — confirmation needs a CURRENT reading; a refusal outranks any history', () => {
  it('a retained Registered behind a fresh 401 is NOT confirmed and DOES need action (the sentence and the flag agree)', () => {
    const seen = mergeProviderResult(undefined, r({ outcome: 'registered', observedState: 'Registered' }));
    const expired = mergeProviderResult(seen, r({ outcome: 'refused-unauthorized', observedState: 'unreadable' }));
    expect(expired.observedState).toBe('Registered'); // kept as history
    expect(providerConfirmed(expired)).toBe(false);
    expect(providerNeedsAction(expired)).toBe(true);
    expect(providerResultLine(expired)).toMatch(/sign-in expired/);
  });
  it('a retained Registered behind an unreadable status (no refusal) is not confirmed, and asks nobody to act', () => {
    const seen = mergeProviderResult(undefined, r({ outcome: 'registered', observedState: 'Registered' }));
    const blind = mergeProviderResult(seen, r({ outcome: 'unavailable', observedState: 'unreadable', observedBy: 'app' }));
    expect(providerConfirmed(blind)).toBe(false);
    expect(providerNeedsAction(blind)).toBe(false);
  });
  it('a refusal recorded as unresolved needs action even if the outcome field says registering', () => {
    // a stored (combined) reading — a fresh one carries no history (R16A-N2)
    expect(providerNeedsAction(r({ outcome: 'registering', observedState: 'Registering', unresolvedRefusal: 'refused-forbidden', combined: true }))).toBe(true);
  });
  it.each([
    [{ outcome: 'not-registered' as const, observedState: 'NotRegistered' as const }, true],
    [{ outcome: 'unknown' as const, observedState: 'Unregistering' as const }, true],
    [{ outcome: 'deferred' as const, observedState: 'NotRegistered' as const }, true],
    [{ outcome: 'registering' as const, observedState: 'Registering' as const }, false],
    [{ outcome: 'registered' as const, observedState: 'Registered' as const }, false],
  ])('%j → needs action %s', (over, expected) => expect(providerNeedsAction(r(over))).toBe(expected));
  it('nothing recorded needs action', () => expect(providerNeedsAction(undefined)).toBe(true));
});

describe('build review R6A1-B1 — foldProviderEvidence carries a recorded deadline across interrupted attempts', () => {
  const later = '2026-10-08T12:00:00.000Z';
  const entry = (over: Partial<ExpressProviderJournalEntryV1>): ExpressProviderJournalEntryV1 => ({ kind: 'provider-registration',
    namespace: 'Microsoft.Compute', subscriptionId: SUB, observedState: 'NotRegistered', observedAt: NOW.toISOString(), observedBy: 'administrator',
    dispatch: 'sent', outcome: 'throttled', at: NOW.toISOString(), ...over });
  it('a throttled answer in the journal survives into the readings the next dispatch consults', () => {
    const folded = foldProviderEvidence({}, SUB, null, [entry({ retryNotBefore: later })]);
    expect(folded['Microsoft.Compute']).toMatchObject({ outcome: 'throttled', retryNotBefore: later });
  });
  it('carried readings, the account readings and the journal combine; the LATER deadline wins', () => {
    const base = { 'Microsoft.Compute': r({ outcome: 'throttled', retryNotBefore: '2026-10-08T11:00:00.000Z' }) };
    const carried = [r({ outcome: 'throttled', retryNotBefore: later })];
    expect(foldProviderEvidence(base, SUB, carried, [entry({ retryNotBefore: '2026-10-08T10:30:00.000Z' })])['Microsoft.Compute'].retryNotBefore).toBe(later);
  });
  it('another subscription\'s readings are dropped, never merged over this one (which would replace its deadline)', () => {
    const other = 'bbbbbbbb-1111-2222-3333-444444444444';
    const base = { 'Microsoft.Compute': r({ outcome: 'throttled', retryNotBefore: later }) };
    const folded = foldProviderEvidence(base, SUB, [r({ subscriptionId: other, outcome: 'registered', observedState: 'Registered' })],
      [entry({ subscriptionId: other, outcome: 'registered', observedState: 'Registered' })]);
    expect(folded['Microsoft.Compute']).toMatchObject({ outcome: 'throttled', retryNotBefore: later });
  });
  it('subscription ids compare case-insensitively', () => {
    expect(foldProviderEvidence({}, SUB.toUpperCase(), null, [entry({ retryNotBefore: later })])['Microsoft.Compute']?.retryNotBefore).toBe(later);
  });
});

describe('build review R6A1-B3 — withinProviderBudget bounds a checkpoint', () => {
  it('rejects with ProviderStepDeadline once the budget is spent, without waiting for the work', async () => {
    const started = Date.now();
    await expect(withinProviderBudget(() => new Promise(() => undefined), 30)).rejects.toBeInstanceOf(ProviderStepDeadline);
    expect(Date.now() - started).toBeLessThan(1_000);
  });
  it('maps the database driver\'s own operation timeout to the same error', async () => {
    const timeout = Object.assign(new Error('timed out'), { name: 'MongoOperationTimeoutError' });
    await expect(withinProviderBudget(() => Promise.reject(timeout), 1_000)).rejects.toBeInstanceOf(ProviderStepDeadline);
  });
  it('a fence refusal is NOT turned into a deadline: it still stops the grant', async () => {
    await expect(withinProviderBudget(() => Promise.reject(new Error('another setup took over')), 1_000)).rejects.toThrow('another setup took over');
  });
  it('no budget left: refused before the work starts', async () => {
    const work = jest.fn(async () => undefined);
    await expect(withinProviderBudget(work, 0)).rejects.toBeInstanceOf(ProviderStepDeadline);
    expect(work).not.toHaveBeenCalled();
  });
  it('within budget: the work\'s answer, and no budget means no bound', async () => {
    await expect(withinProviderBudget(async () => 7, 1_000)).resolves.toBe(7);
    await expect(withinProviderBudget(async () => 8, undefined)).resolves.toBe(8);
  });
});

describe('build review round 7 — provider evidence survives every interruption, per subscription and namespace', () => {
  const later = '2026-10-08T12:00:00.000Z';
  const OTHER = 'bbbbbbbb-1111-2222-3333-444444444444';
  const entry = (over: Partial<ExpressProviderJournalEntryV1>): ExpressProviderJournalEntryV1 => ({ kind: 'provider-registration',
    namespace: 'Microsoft.Compute', subscriptionId: SUB, observedState: 'NotRegistered', observedAt: NOW.toISOString(), observedBy: 'administrator',
    dispatch: 'none', outcome: 'not-registered', at: NOW.toISOString(), ...over });

  it('R7A-B2: a resume chain A -> B -> A keeps A\'s deadline (evidence is never filtered to one subscription when carried)', () => {
    const afterA = providerEvidenceOf(null, [entry({ dispatch: 'sent', outcome: 'throttled', retryNotBefore: later })]);
    const afterB = providerEvidenceOf(afterA, [entry({ subscriptionId: OTHER, outcome: 'deferred' })]);
    expect(afterB).toHaveLength(2);
    expect(foldProviderEvidence({}, SUB, afterB, null)['Microsoft.Compute']).toMatchObject({ retryNotBefore: later });
    // ... and A's deadline does not throttle B
    expect(foldProviderEvidence({}, OTHER, afterB, null)['Microsoft.Compute']?.retryNotBefore).toBeUndefined();
  });

  it('R7A-B3: a before-dispatch step with nothing after it folds as "sent, outcome unknown" — never as "not sent"', () => {
    const [only] = providerEvidenceOf(null, [entry({ stage: 'before-dispatch' })]);
    // R10A-B1: the step's own outcome is kept as recorded; "may have been sent" is its own part
    expect(only).toMatchObject({ outcome: 'not-registered', dispatch: 'none', uncertainSince: NOW.toISOString() });
    expect(providerUncertain(only)).toBe(true);
    expect(providerResultLine(only)).toBe('Microsoft.Compute: a register request may have been sent; the outcome is unknown.');
  });

  it('R7A-B3: a before-dispatch step followed by its recorded answer folds as that answer', () => {
    const answeredAt = '2026-10-08T10:00:02.000Z';
    const [done] = providerEvidenceOf(null, [entry({ stage: 'before-dispatch' }), entry({ dispatch: 'sent', outcome: 'throttled', retryNotBefore: later, at: answeredAt })]);
    expect(done).toMatchObject({ dispatch: 'sent', outcome: 'throttled', retryNotBefore: later });
    expect(providerUncertain(done)).toBe(false);
  });

  it('R7A-B3: a NOT-DISPATCHED record after the fenced step settles it: nothing was sent', () => {
    const [done] = providerEvidenceOf(null, [entry({ stage: 'before-dispatch' }), entry({ outcome: 'deferred', stage: 'not-dispatched', at: '2026-10-08T10:00:01.000Z' })]);
    expect(done).toMatchObject({ dispatch: 'none', outcome: 'deferred' });
    expect(providerUncertain(done)).toBe(false);
    expect(providerResultLine(entry({ outcome: 'deferred', stage: 'not-dispatched' }))).toBe('Microsoft.Compute: registration was postponed; no register request was sent.');
  });

  it('R9: a deferral WITHOUT the not-dispatched mark, re-stating the fenced step\'s own reading, does not settle it', () => {
    const [still] = providerEvidenceOf(null, [entry({ stage: 'before-dispatch' }), entry({ outcome: 'deferred', at: '2026-10-08T10:00:01.000Z' })]);
    expect(providerUncertain(still)).toBe(true);
    expect(providerResultLine(still)).toBe('Microsoft.Compute: a register request may have been sent; the outcome is unknown.');
  });

  it('R7A-B3: a trailing before-dispatch step for ONE namespace is not resolved by another namespace\'s later entry', () => {
    const folded = providerEvidenceOf(null, [entry({ stage: 'before-dispatch' }), entry({ namespace: 'Microsoft.Network', outcome: 'registered', observedState: 'Registered' })]);
    expect(providerUncertain(folded.find((x) => x.namespace === 'Microsoft.Compute')!)).toBe(true);
  });

  it('the journal\'s before-dispatch line says the request was about to be sent', () => {
    expect(providerResultLine(entry({ stage: 'before-dispatch' }))).toBe('Microsoft.Compute is not registered; a register request was about to be sent.');
  });

  it('R7A-N1: an aggregate that carries an unresolved refusal keeps it when folded again', () => {
    // distinct times: the newest answer is NOT the refusal, so only the carried refusal can keep it
    const seen = mergeProviderResult(undefined, r({ outcome: 'registering', observedState: 'Registering', observedAt: '2026-10-08T10:00:00.000Z' }));
    const refused = mergeProviderResult(seen, r({ outcome: 'refused-unauthorized', observedState: 'unreadable', observedAt: '2026-10-08T10:01:00.000Z' }));
    const blind = mergeProviderResult(refused, r({ outcome: 'unavailable', observedState: 'unreadable', observedAt: '2026-10-08T10:02:00.000Z' }));
    expect(blind.outcome).toBe('unavailable');
    expect(blind.unresolvedRefusal).toBe('refused-unauthorized');
    const carriedAgain = mergeProviderResult(undefined, blind);
    expect(carriedAgain.unresolvedRefusal).toBe('refused-unauthorized');
    expect(providerNeedsAction(carriedAgain)).toBe(true);
    // a second fold over a later transient does not lose it either
    expect(mergeProviderResult(carriedAgain, blind).unresolvedRefusal).toBe('refused-unauthorized');
  });

  it('an aggregate with a RETAINED Registered observation does not clear a refusal (only a current registered outcome does)', () => {
    const seen = mergeProviderResult(undefined, r({ outcome: 'registered', observedState: 'Registered', observedAt: '2026-10-08T10:00:00.000Z' }));
    const refused = mergeProviderResult(seen, r({ outcome: 'refused-forbidden', observedState: 'unreadable', observedAt: '2026-10-08T10:01:00.000Z' }));
    const later = mergeProviderResult(refused, r({ outcome: 'unavailable', observedState: 'unreadable', observedAt: '2026-10-08T10:02:00.000Z' }));
    expect(later.observedState).toBe('Registered'); // retained as history
    expect(later.unresolvedRefusal).toBe('refused-forbidden');
    // re-folded on its own, the retained Registered observation still does not count as progress
    expect(mergeProviderResult(undefined, later).unresolvedRefusal).toBe('refused-forbidden');
    const prior = mergeProviderResult(undefined, r({ outcome: 'not-registered', observedAt: '2026-10-08T09:59:00.000Z' }));
    expect(mergeProviderResult(prior, later).unresolvedRefusal).toBe('refused-forbidden');
  });

  it('R10A-B3 guard: whatever produced it, a reading with a "registered" outcome AND an unresolved refusal shows the refusal', () => {
    expect(providerResultLine(r({ outcome: 'registered', observedState: 'Registered', unresolvedRefusal: 'refused-forbidden', combined: true })))
      .toMatch(/registration was refused/);
  });
});

describe('build review round 8 — readings combine in the order of their own time; uncertainty stays until a valid read', () => {
  const at = (iso: string) => ({ observedAt: iso, asOf: iso });

  it('R8A-B2: an OLDER refusal folded after a NEWER Registered does not come back (order of time, not of calls)', () => {
    const newerRegistered = mergeProviderResult(undefined, r({ outcome: 'registered', observedState: 'Registered', ...at('2026-10-08T11:00:00.000Z') }));
    const olderRefusal = r({ outcome: 'refused-forbidden', observedState: 'unreadable', dispatch: 'sent', ...at('2026-10-08T10:00:00.000Z') });
    const merged = mergeProviderResult(newerRegistered, olderRefusal);
    expect(merged.unresolvedRefusal).toBeNull();
    expect(merged.outcome).toBe('registered');
    expect(providerNeedsAction(merged)).toBe(false);
    expect(merged.asOf).toBe('2026-10-08T11:00:00.000Z');
  });

  it('a NEWER refusal after an older Registered still wins (the time order is the rule, both ways)', () => {
    const olderRegistered = mergeProviderResult(undefined, r({ outcome: 'registered', observedState: 'Registered', ...at('2026-10-08T10:00:00.000Z') }));
    const merged = mergeProviderResult(olderRegistered, r({ outcome: 'refused-unauthorized', observedState: 'unreadable', ...at('2026-10-08T11:00:00.000Z') }));
    expect(merged.unresolvedRefusal).toBe('refused-unauthorized');
    expect(providerNeedsAction(merged)).toBe(true);
  });

  it('readings without asOf (stored before it existed) fall back to observedAt, then to call order', () => {
    const a = r({ outcome: 'registered', observedState: 'Registered', observedAt: '2026-10-08T11:00:00.000Z' });
    const b = r({ outcome: 'refused-forbidden', observedState: 'unreadable', observedAt: '2026-10-08T10:00:00.000Z' });
    expect(mergeProviderResult(a, b).unresolvedRefusal).toBeNull();
  });

  it('R8A-B1: a request that MAY have been sent stays so after a newer answer that read nothing', () => {
    const maybe = mergeProviderResult(undefined, r({ outcome: 'unknown', dispatch: 'sent-outcome-unknown', ...at('2026-10-08T10:00:00.000Z') }));
    const deferredNoRead = mergeProviderResult(maybe, r({ outcome: 'deferred', observedState: 'unreadable', dispatch: 'none', ...at('2026-10-08T10:05:00.000Z') }));
    expect(providerUncertain(deferredNoRead)).toBe(true);
    expect(providerNeedsAction(deferredNoRead)).toBe(true);
    expect(providerResultLine(deferredNoRead)).toBe('Microsoft.Compute: a register request may have been sent; the outcome is unknown.');
  });

  it('... and a newer VALID reading resolves it', () => {
    const maybe = mergeProviderResult(undefined, r({ outcome: 'unknown', dispatch: 'sent-outcome-unknown', ...at('2026-10-08T10:00:00.000Z') }));
    expect(mergeProviderResult(maybe, r({ outcome: 'registering', observedState: 'Registering', ...at('2026-10-08T10:05:00.000Z') })))
      .toMatchObject({ dispatch: 'none', outcome: 'registering' });
    expect(mergeProviderResult(maybe, r({ outcome: 'deferred', observedState: 'NotRegistered', ...at('2026-10-08T10:05:00.000Z') })))
      .toMatchObject({ dispatch: 'none', outcome: 'deferred' });
  });

  it('R8A-B1 through the journal: a possibly-sent step then a deferral that read nothing (same attempt retried)', () => {
    const journal: ExpressProviderJournalEntryV1[] = [
      { kind: 'provider-registration', namespace: 'Microsoft.Compute', subscriptionId: SUB, observedState: 'NotRegistered', observedAt: '2026-10-08T10:00:00.000Z',
        observedBy: 'administrator', dispatch: 'none', outcome: 'not-registered', at: '2026-10-08T10:00:00.000Z', stage: 'before-dispatch' },
      { kind: 'provider-registration', namespace: 'Microsoft.Compute', subscriptionId: SUB, observedState: 'unreadable', observedAt: '2026-10-08T10:05:00.000Z',
        observedBy: 'administrator', dispatch: 'none', outcome: 'deferred', at: '2026-10-08T10:05:00.000Z' },
    ];
    // a later step exists, but it read nothing: the request is still "may have been sent"
    expect(providerUncertain(providerEvidenceOf(null, journal)[0])).toBe(true);
  });
});

describe('build review round 9 — combining is ORDER- and GROUPING-independent (each part by its own time)', () => {
  const t = (m: number) => `2026-10-08T10:${String(m).padStart(2, '0')}:00.000Z`;
  const at = (m: number) => ({ observedAt: t(m), asOf: t(m) });
  const canon = (x: ExpressProviderResultV1) => JSON.stringify(Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))));
  const fold = (xs: ExpressProviderResultV1[]) => xs.reduce<ExpressProviderResultV1 | undefined>((acc, x) => mergeProviderResult(acc, x), undefined)!;
  const permutations = <T,>(xs: T[]): T[][] => xs.length <= 1 ? [xs] : xs.flatMap((x, i) => permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p]));

  it('R9A-B1: A refused 10:01, B registered 10:02, C unavailable 10:03 — every order and grouping clears the refusal', () => {
    const A = r({ outcome: 'refused-forbidden', observedState: 'NotRegistered', dispatch: 'sent', retryNotBefore: t(9), ...at(1) });
    const B = r({ outcome: 'registered', observedState: 'Registered', ...at(2) });
    const C = r({ outcome: 'unavailable', observedState: 'unreadable', ...at(3) });
    const results = new Set<string>();
    for (const p of permutations([A, B, C])) {
      results.add(canon(fold(p)));
      results.add(canon(mergeProviderResult(fold([p[0], p[1]]), p[2])));
      results.add(canon(mergeProviderResult(p[0], fold([p[1], p[2]]))));
    }
    expect(results.size).toBe(1);
    const one = fold([A, B, C]);
    expect(one).toMatchObject({ unresolvedRefusal: null, observedState: 'Registered', outcome: 'unavailable' });
    expect(providerNeedsAction(one)).toBe(false);
  });

  it('R9A-B2: an uncertain request is not settled by an OLDER observation, whatever the grouping', () => {
    const A = r({ outcome: 'not-registered', observedState: 'NotRegistered', ...at(1) });
    const B = r({ outcome: 'unknown', observedState: 'NotRegistered', dispatch: 'sent-outcome-unknown', ...at(2) });
    const C = r({ outcome: 'unavailable', observedState: 'unreadable', ...at(3) });
    for (const p of permutations([A, B, C])) {
      expect(providerUncertain(fold(p))).toBe(true);
      expect(providerUncertain(mergeProviderResult(fold([p[0], p[1]]), p[2]))).toBe(true);
      expect(providerUncertain(mergeProviderResult(p[0], fold([p[1], p[2]])))).toBe(true);
    }
  });

  it('property: 200 random sets of up to 5 timed readings give ONE result over every permutation and split', () => {
    let seed = 7;
    const rand = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
    const kinds: Array<Partial<ExpressProviderResultV1>> = [
      { outcome: 'registered', observedState: 'Registered' }, { outcome: 'registering', observedState: 'Registering' },
      { outcome: 'not-registered', observedState: 'NotRegistered' }, { outcome: 'refused-forbidden', observedState: 'unreadable', dispatch: 'sent' },
      { outcome: 'refused-unauthorized', observedState: 'unreadable' }, { outcome: 'unavailable', observedState: 'unreadable' },
      { outcome: 'unknown', observedState: 'NotRegistered', dispatch: 'sent-outcome-unknown' }, { outcome: 'throttled', observedState: 'NotRegistered', dispatch: 'sent' },
      { outcome: 'deferred', observedState: 'unreadable' }, { outcome: 'registering', observedState: 'Registering', dispatch: 'sent' },
    ];
    for (let round = 0; round < 200; round++) {
      const n = 2 + rand(4);
      const minutes = [...new Set(Array.from({ length: n }, () => 1 + rand(50)))]; // distinct answer times
      const readings = minutes.map((m) => {
        const k = kinds[rand(kinds.length)];
        return r({ ...k, ...at(m), ...(rand(3) === 0 ? { retryNotBefore: t(10 + rand(49)) } : {}) });
      });
      const seen = new Set<string>();
      for (const p of permutations(readings)) {
        seen.add(canon(fold(p)));
        for (let cut = 1; cut < p.length; cut++) seen.add(canon(mergeProviderResult(fold(p.slice(0, cut)), fold(p.slice(cut)))));
      }
      expect({ round, results: seen.size }).toEqual({ round, results: 1 });
    }
  });
});

describe('build review round 10 — no rewritten state, a fixed tie rule, the sentence never hides a refusal', () => {
  const t = (m: number) => `2026-10-08T10:${String(m).padStart(2, '0')}:00.000Z`;
  const at = (m: number) => ({ observedAt: t(m), asOf: t(m) });
  const canon = (x: ExpressProviderResultV1) => JSON.stringify(Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))));

  it('R10A-B1: settling an uncertain request keeps the newest answer as given, and re-merging changes nothing (idempotence)', () => {
    const A = r({ outcome: 'unknown', observedState: 'NotRegistered', dispatch: 'sent-outcome-unknown', ...at(1) });
    const B = r({ outcome: 'unavailable', observedState: 'unreadable', ...at(3) });
    const C = r({ outcome: 'registered', observedState: 'Registered', ...at(2) });
    const X = mergeProviderResult(mergeProviderResult(A, B), C);
    const Y = mergeProviderResult(mergeProviderResult(A, C), B);
    expect(canon(X)).toBe(canon(Y));
    expect(X).toMatchObject({ outcome: 'unavailable', dispatch: 'none', observedState: 'Registered' });
    expect(providerUncertain(X)).toBe(false);
    expect(providerResultLine(X)).toBe('Microsoft.Compute: status unavailable (last seen registered).');
    expect(canon(mergeProviderResult(X, X))).toBe(canon(X));
    expect(canon(mergeProviderResult(X, C))).toBe(canon(X));
    expect(canon(mergeProviderResult(X, A))).toBe(canon(X));
  });

  it('R10A-B2: two answers at the SAME instant give one result in either order — the one claiming less', () => {
    const X = r({ outcome: 'registered', observedState: 'Registered', ...at(1) });
    const Y = r({ outcome: 'not-registered', observedState: 'NotRegistered', ...at(1) });
    const xy = mergeProviderResult(X, Y); const yx = mergeProviderResult(Y, X);
    expect(canon(xy)).toBe(canon(yx));
    expect(providerConfirmed(xy)).toBe(false);
    expect(providerResultLine(xy)).toBe('Microsoft.Compute is not registered.');
  });

  it('R10A-B3: a refusal kept at a tie is what the sentence says — never "is registered"', () => {
    const A = r({ outcome: 'refused-forbidden', observedState: 'unreadable', observedAt: t(1) });
    const B = r({ outcome: 'registered', observedState: 'Registered', observedAt: t(1) });
    for (const m of [mergeProviderResult(A, B), mergeProviderResult(B, A)]) {
      expect(m.unresolvedRefusal).toBe('refused-forbidden');
      expect(providerNeedsAction(m)).toBe(true);
      expect(providerResultLine(m)).toMatch(/registration was refused/);
    }
  });

  it('property with TIES and idempotence: 200 random sets incl. equal times give one result over every permutation, split and repeat', () => {
    let seed = 11;
    const rand = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
    const kinds: Array<Partial<ExpressProviderResultV1>> = [
      { outcome: 'registered', observedState: 'Registered' }, { outcome: 'registering', observedState: 'Registering' },
      { outcome: 'not-registered', observedState: 'NotRegistered' }, { outcome: 'refused-forbidden', observedState: 'unreadable', dispatch: 'sent' },
      { outcome: 'refused-unauthorized', observedState: 'unreadable' }, { outcome: 'unavailable', observedState: 'unreadable' },
      { outcome: 'unknown', observedState: 'NotRegistered', dispatch: 'sent-outcome-unknown' }, { outcome: 'throttled', observedState: 'NotRegistered', dispatch: 'sent' },
      { outcome: 'deferred', observedState: 'unreadable' }, { outcome: 'registering', observedState: 'Registering', dispatch: 'sent' },
    ];
    const fold = (xs: ExpressProviderResultV1[]) => xs.reduce<ExpressProviderResultV1 | undefined>((acc, x) => mergeProviderResult(acc, x), undefined)!;
    const permutations = <T,>(xs: T[]): T[][] => xs.length <= 1 ? [xs] : xs.flatMap((x, i) => permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p]));
    for (let round = 0; round < 200; round++) {
      const n = 2 + rand(4);
      const readings = Array.from({ length: n }, () => r({ ...kinds[rand(kinds.length)], ...at(1 + rand(4)), // few minutes: many ties
        ...(rand(3) === 0 ? { retryNotBefore: t(10 + rand(49)) } : {}) }));
      const seen = new Set<string>();
      for (const p of permutations(readings)) {
        const whole = fold(p);
        seen.add(canon(whole));
        for (let cut = 1; cut < p.length; cut++) seen.add(canon(mergeProviderResult(fold(p.slice(0, cut)), fold(p.slice(cut)))));
        seen.add(canon(mergeProviderResult(whole, whole)));
        seen.add(canon(mergeProviderResult(whole, p[0])));
      }
      expect({ round, results: seen.size }).toEqual({ round, results: 1 });
    }
  });
});

describe('build review round 11 — ties are broken by each part\'s OWN fields, never by rewritten content', () => {
  const t = (s: number) => `2026-10-08T10:00:0${s}.000Z`;
  const canon = (x: ExpressProviderResultV1) => JSON.stringify(Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))));

  it('R11A-B1 (a): a reading without asOf and one differing only in dispatch combine the same in either order', () => {
    const A = r({ observedAt: t(1), observedState: 'unreadable', outcome: 'unknown', dispatch: 'none' });
    const B = r({ observedAt: t(1), observedState: 'unreadable', outcome: 'unknown', dispatch: 'sent-outcome-unknown' });
    const ab = mergeProviderResult(mergeProviderResult(undefined, A), B);
    const ba = mergeProviderResult(mergeProviderResult(undefined, B), A);
    expect(canon(ab)).toBe(canon(ba));
    expect(ab.dispatch).toBe('sent-outcome-unknown'); // the less certain one, at a tie
  });

  it('R11A-B1 (b): an aggregate\'s newer answer time does not break a tie between older observations', () => {
    const A = r({ asOf: t(1), observedAt: t(1), observedState: 'NotRegistered', outcome: 'unknown', dispatch: 'sent', observedBy: 'app' });
    const B = r({ asOf: t(1), observedAt: t(1), observedState: 'NotRegistered', outcome: 'unknown', dispatch: 'none', observedBy: 'administrator' });
    const C = r({ asOf: t(2), observedAt: t(2), observedState: 'unreadable', outcome: 'unavailable', dispatch: 'none', observedBy: 'administrator' });
    const left = mergeProviderResult(mergeProviderResult(A, B), C);
    const right = mergeProviderResult(A, mergeProviderResult(B, C));
    expect(canon(left)).toBe(canon(right));
    expect(left.observedBy).toBe('administrator');
  });

  it('property over a WIDER space: raw readings (with and without asOf, either observer, every dispatch) AND pre-combined aggregates as inputs', () => {
    let seed = 23;
    const rand = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
    const outcomes = ['registered', 'registering', 'not-registered', 'refused-forbidden', 'refused-unauthorized', 'unavailable', 'unknown', 'throttled', 'deferred'] as const;
    const states = ['Registered', 'Registering', 'NotRegistered', 'unreadable'] as const;
    const dispatches = ['none', 'sent', 'sent-outcome-unknown'] as const;
    const raw = (): ExpressProviderResultV1 => {
      const time = t(1 + rand(3));
      return r({ outcome: outcomes[rand(outcomes.length)], observedState: states[rand(states.length)], dispatch: dispatches[rand(dispatches.length)],
        observedBy: rand(2) ? 'app' : 'administrator', observedAt: time, ...(rand(2) ? { asOf: time } : {}),
        ...(rand(4) === 0 ? { retryNotBefore: `2026-10-08T11:${String(rand(59)).padStart(2, '0')}:00.000Z` } : {}) });
    };
    const fold = (xs: ExpressProviderResultV1[]) => xs.reduce<ExpressProviderResultV1 | undefined>((acc, x) => mergeProviderResult(acc, x), undefined)!;
    const permutations = <T,>(xs: T[]): T[][] => xs.length <= 1 ? [xs] : xs.flatMap((x, i) => permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p]));
    for (let round = 0; round < 300; round++) {
      const base = Array.from({ length: 2 + rand(3) }, raw);
      // half the rounds feed in a PRE-COMBINED aggregate of some raw readings, as resume and completion do
      const inputs = rand(2) ? base : [...base, fold(base.slice(0, 2))];
      const seen = new Set<string>();
      for (const p of permutations(inputs)) {
        const whole = fold(p);
        seen.add(canon(whole));
        for (let cut = 1; cut < p.length; cut++) seen.add(canon(mergeProviderResult(fold(p.slice(0, cut)), fold(p.slice(cut)))));
        seen.add(canon(mergeProviderResult(whole, whole)));
      }
      expect({ round, results: seen.size }).toEqual({ round, results: 1 });
    }
  });
});

describe('build review round 12 — a combined reading is never re-derived; one spelling per instant; unknown times stay conservative', () => {
  const t = (m: number) => `2026-10-08T10:0${m}:00.000Z`;
  const base = (over: Partial<ExpressProviderResultV1>) => r({ outcome: 'unavailable', dispatch: 'none', observedState: 'unreadable', observedBy: 'app',
    observedAt: t(3), asOf: t(3), ...over });
  const canon = (x: ExpressProviderResultV1) => JSON.stringify(Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))));

  it('R12A-B1: a reading combined once is idempotent and grouping-independent, even from inconsistent input', () => {
    const A = base({ outcome: 'refused-forbidden', refusedAt: t(1), progressAt: t(2), observedState: 'Registered', observedAt: t(2) });
    const B = base({ observedAt: t(4), asOf: t(4) });
    const X = mergeProviderResult(undefined, A);
    expect(X.combined).toBe(true);
    expect(canon(mergeProviderResult(X, X))).toBe(canon(X));
    expect(canon(mergeProviderResult(mergeProviderResult(A, A), B))).toBe(canon(mergeProviderResult(A, mergeProviderResult(A, B))));
    // the sentence and the action flag agree
    expect(providerNeedsAction(X) === /refused/.test(providerResultLine(X))).toBe(true);
  });

  it('R12A-B1: a combined reading whose shown outcome is a refusal it has CLEARED does not show the refusal', () => {
    const cleared = { ...base({ outcome: 'refused-forbidden', observedState: 'Registered', observedAt: t(2) }), combined: true as const,
      unresolvedRefusal: null, progressAt: t(2) };
    expect(providerResultLine(cleared)).not.toMatch(/refused/);
    expect(providerNeedsAction(cleared)).toBe(false);
    expect(mergeProviderResult(cleared, cleared).unresolvedRefusal).toBeNull();
  });

  it('R12A-B2: the same instant in different spellings combines to one result in either order', () => {
    const P = base({ retryNotBefore: '2026-10-08T11:00:00Z', observedAt: '2026-10-08T10:03:00Z', asOf: '2026-10-08T10:03:00Z' });
    const Q = base({ retryNotBefore: '2026-10-08T11:00:00+00:00', observedAt: '2026-10-08T10:03:00.000+00:00', asOf: '2026-10-08T12:03:00+02:00' });
    expect(canon(mergeProviderResult(P, Q))).toBe(canon(mergeProviderResult(Q, P)));
    expect(mergeProviderResult(P, Q)).toMatchObject({ retryNotBefore: '2026-10-08T11:00:00.000Z', asOf: '2026-10-08T10:03:00.000Z' });
  });

  it('R12A-N1: a "may have been sent" with an unreadable start time is NOT settled by default', () => {
    const bad = base({ dispatch: 'sent-outcome-unknown', outcome: 'unknown', asOf: 'bad', observedAt: 'bad', uncertainSince: 'bad' });
    expect(providerUncertain(mergeProviderResult(undefined, bad))).toBe(true);
    // ... and a valid later reading settles it
    expect(providerUncertain(mergeProviderResult(bad, base({ outcome: 'registering', observedState: 'Registering', observedAt: t(5), asOf: t(5) })))).toBe(false);
  });
});

describe('build review round 13 — invalid and empty times stay deterministic and conservative', () => {
  const shared = { observedState: 'unreadable' as const, observedBy: 'app' as const, outcome: 'unavailable' as const, dispatch: 'none' as const };
  const canon = (x: ExpressProviderResultV1) => JSON.stringify(Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))));

  it('R13A-B1: two different invalid times give one result in either order, fresh or combined', () => {
    const A = r({ ...shared, observedAt: 'bad-a' }); const B = r({ ...shared, observedAt: 'bad-z' });
    expect(canon(mergeProviderResult(A, B))).toBe(canon(mergeProviderResult(B, A)));
    const cA = mergeProviderResult(undefined, A);
    expect(canon(mergeProviderResult(cA, B))).toBe(canon(mergeProviderResult(B, cA)));
  });

  it('R13A-N1: an empty uncertainty start is kept (present, unreadable) and stays open', () => {
    const raw = r({ ...shared, observedAt: '', outcome: 'unknown', dispatch: 'sent-outcome-unknown' });
    expect(providerUncertain(raw)).toBe(true);
    const combined = mergeProviderResult(undefined, raw);
    expect(combined.uncertainSince).toBe('');
    expect(providerUncertain(combined)).toBe(true);
    expect(providerResultLine(combined)).toMatch(/may have been sent/);
  });
});

describe('build review round 14 — one spelling for the subscription; an absent time never ties with a present one', () => {
  const canon = (x: ExpressProviderResultV1) => JSON.stringify(Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))));
  const A = r({ observedState: 'unreadable', outcome: 'unavailable', dispatch: 'none', observedAt: '2026-10-08T10:00:00Z', observedBy: 'app' });

  it('R14A-B1: subscription ids differing only in case combine to one result in either order', () => {
    const B = { ...A, subscriptionId: A.subscriptionId.toUpperCase() };
    expect(canon(mergeProviderResult(A, B))).toBe(canon(mergeProviderResult(B, A)));
    expect(mergeProviderResult(A, B).subscriptionId).toBe(A.subscriptionId.toLowerCase());
  });

  it('R14A-N1: an absent refusal time and an empty one give one result in either order', () => {
    const C = { ...A, combined: true as const, unresolvedRefusal: 'refused-forbidden' as const };
    const D = { ...C, refusedAt: '' };
    expect(canon(mergeProviderResult(C, D))).toBe(canon(mergeProviderResult(D, C)));
  });
});

describe('build review round 15 — a combined reading keeps its own answer time; one refusal rule everywhere', () => {
  const canon = (x: ExpressProviderResultV1) => JSON.stringify(Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))));
  const shared = { subscriptionId: 'abc', namespace: 'Microsoft.Compute', dispatch: 'none' as const, observedBy: 'app' as const };

  it('R15A-B1: an answer without a time does not borrow another candidate\'s observation time on the next merge', () => {
    const A = { ...shared, outcome: 'registered' as const, observedState: 'Registered' as const, observedAt: '2026-10-08T00:00:00Z' };
    const B = { ...shared, outcome: 'unavailable' as const, observedState: 'unreadable' as const, observedAt: '2026-10-08T00:00:01Z', asOf: '' };
    const C = { ...shared, outcome: 'unknown' as const, observedState: 'unreadable' as const } as unknown as ExpressProviderResultV1; // contract-invalid: no observedAt
    const left = mergeProviderResult(mergeProviderResult(A, B), C);
    const right = mergeProviderResult(A, mergeProviderResult(B, C));
    expect(canon(left)).toBe(canon(right));
  });

  it('R15A-N1: a fresh 401/403 reading is a refusal for the sentence AND both predicates', () => {
    const fresh = r({ outcome: 'refused-unauthorized', observedState: 'Registered', dispatch: 'none' });
    expect(providerResultLine(fresh)).toMatch(/sign in again/);
    expect(providerConfirmed(fresh)).toBe(false);
    expect(providerNeedsAction(fresh)).toBe(true);
  });
});

describe('build review round 16 — the sentence asks for action only where the action flag does', () => {
  const shared = { subscriptionId: 'abc', namespace: 'Microsoft.Compute', observedBy: 'app' as const };
  it('R16A-B1: a conflict behind a retained Registering observation does not say "try again later"', () => {
    const A = { ...shared, outcome: 'registering' as const, observedState: 'Registering' as const, observedAt: '2026-10-08T00:00:00Z', dispatch: 'none' as const };
    const B = { ...shared, outcome: 'conflict' as const, observedState: 'unreadable' as const, observedAt: '2026-10-08T00:01:00Z', dispatch: 'sent' as const };
    const m = mergeProviderResult(A, B);
    expect(providerNeedsAction(m)).toBe(false);
    expect(providerResultLine(m)).toBe('Microsoft.Compute: status unavailable (last seen registering).');
  });
  it('... while a conflict after a NotRegistered reading still asks to try again (and needs action)', () => {
    const m = mergeProviderResult(undefined, r({ outcome: 'conflict', observedState: 'NotRegistered', dispatch: 'sent' }));
    expect(providerNeedsAction(m)).toBe(true);
    expect(providerResultLine(m)).toMatch(/try again later/);
  });
  it('R16A-N2: a FRESH reading carries no history — a stray unresolvedRefusal is neither shown nor kept', () => {
    const fresh = r({ observedState: 'unreadable', outcome: 'unavailable', unresolvedRefusal: 'refused-forbidden' });
    expect(providerResultLine(fresh)).not.toMatch(/refused/);
    expect(mergeProviderResult(undefined, fresh).unresolvedRefusal).toBeNull();
    expect(providerNeedsAction(fresh)).toBe(providerNeedsAction(mergeProviderResult(undefined, fresh)));
  });
  it('agreement sweep: on every combined reading of the round-10 generator space, a sentence asking to act ⇔ providerNeedsAction', () => {
    const outcomes = ['registered', 'registering', 'not-registered', 'refused-forbidden', 'refused-unauthorized', 'unavailable', 'unknown', 'throttled', 'deferred', 'conflict', 'malformed'] as const;
    const states = ['Registered', 'Registering', 'NotRegistered', 'Unregistering', 'unreadable'] as const;
    const dispatches = ['none', 'sent', 'sent-outcome-unknown'] as const;
    const asksToAct = /refused|sign in again|try again|postponed|may have been sent|is not registered|being unregistered|status unavailable(?! \(last seen regist)/;
    for (const o1 of outcomes) for (const s1 of states) for (const d1 of dispatches) for (const o2 of outcomes) for (const s2 of ['Registered', 'Registering', 'unreadable'] as const) {
      const m = mergeProviderResult(r({ outcome: o1, observedState: s1, dispatch: d1, observedAt: '2026-10-08T00:00:00Z' }),
        r({ outcome: o2, observedState: s2, dispatch: 'none', observedAt: '2026-10-08T00:01:00Z' }));
      const line = providerResultLine(m);
      if (providerConfirmed(m)) expect(line).toMatch(/is registered\.$/);
      expect({ line, needs: providerNeedsAction(m) }).toEqual({ line, needs: asksToAct.test(line) });
    }
  });
});
