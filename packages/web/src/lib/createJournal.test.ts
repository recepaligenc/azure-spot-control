import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CreateBoxRequestV1 } from '@idlezero/contracts';
import { ApiError } from '../api';
import { clearJournal, journalStorageAvailable, journalVerdict, loadJournal, newRequestId, saveJournal, type CreateJournalV1 } from './createJournal';

const scope = { orgId: 'o1', userId: 'ali' };
const payload: CreateBoxRequestV1 = { name: 'web-2', accountId: 'ac1', region: 'eastus', size: 'Standard_D2as_v5', requestId: '00000000-0000-4000-8000-000000000001' };
const entry = (over: Partial<CreateJournalV1> = {}): CreateJournalV1 => ({
  v: 1, requestId: payload.requestId!, scope, name: 'web-2', templateId: null, payload, startedAt: '2026-10-27T10:00:00.000Z', ...over,
});

afterEach(() => { localStorage.clear(); vi.restoreAllMocks(); });

describe('the create journal — written BEFORE the request, kept until a no-attempt rejection or failed-safely', () => {
  it('round-trips the exact payload and request id for the same org and user', () => {
    expect(saveJournal(entry())).toBe(true);
    expect(loadJournal(scope)).toEqual(entry());
  });
  it('is invisible to another org or user (never resumed across people)', () => {
    saveJournal(entry());
    expect(loadJournal({ orgId: 'o2', userId: 'ali' })).toBeNull();
    expect(loadJournal({ orgId: 'o1', userId: 'bob' })).toBeNull();
  });
  it('corrupt, partial and wrong-version records are dropped, never thrown', () => {
    localStorage.setItem('idlezero.create.journal.v1', '{not json');
    expect(loadJournal(scope)).toBeNull();
    for (const bad of [{ v: 2 }, { ...entry(), requestId: '' }, { ...entry(), payload: null }, { ...entry(), scope: undefined }, { ...entry(), templateId: 7 }]) {
      localStorage.setItem('idlezero.create.journal.v1', JSON.stringify(bad));
      expect(loadJournal(scope)).toBeNull();
    }
  });
  it('clear removes it', () => {
    saveJournal(entry());
    clearJournal();
    expect(loadJournal(scope)).toBeNull();
  });
  it('blocked storage: availability reads false, a write reports false, a read is null — the form warns instead of pretending', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied'); });
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied'); });
    expect(journalStorageAvailable()).toBe(false);
    expect(saveJournal(entry())).toBe(false);
    expect(loadJournal(scope)).toBeNull();
  });
  it('newRequestId mints a UUID each time', () => {
    const a = newRequestId();
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(newRequestId()).not.toBe(a);
  });
});

describe('journalVerdict — ONLY the no-attempt marker ends the journal; every other outcome keeps it (design §3.3 (b))', () => {
  const api = (status: number, body?: Record<string, unknown>, code?: string) => new ApiError(status, 'm', code, undefined, undefined, body);
  it('attempt:"none" on a 400 / 402 / 409 rejection → none', () => {
    for (const s of [400, 402, 409]) expect(journalVerdict(api(s, { attempt: 'none' }))).toBe('none');
  });
  it.each([
    ['CREATE_IN_PROGRESS', 409], ['CREATE_UNRESOLVED', 409], ['CREATE_LANDED_INCOMPLETE', 409], ['CREATE_DELETED', 409], ['CREATE_REAPED', 409],
    ['a 408', 408], ['a post-reservation 401', 401], ['a post-reservation 403', 403], ['a 5xx', 503],
  ] as const)('%s → keep', (code, status) => {
    expect(journalVerdict(api(status, { code }, code.startsWith('CREATE') ? code : undefined))).toBe('keep');
  });
  it('a body WITHOUT the marker, a different marker value, a non-ApiError and a network error → keep', () => {
    expect(journalVerdict(api(400, {}))).toBe('keep');
    expect(journalVerdict(api(400))).toBe('keep');
    expect(journalVerdict(api(400, { attempt: 'maybe' }))).toBe('keep');
    expect(journalVerdict(new Error('network down'))).toBe('keep');
    expect(journalVerdict(undefined)).toBe('keep');
  });
});
