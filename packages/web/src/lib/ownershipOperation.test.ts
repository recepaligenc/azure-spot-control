import { describe, expect, it } from 'vitest';
import { operationWords, ownershipRefusalOf, ownershipActionBlock, refusalWords, unconfirmedWords, utcClock } from './ownershipOperation';
import type { OwnershipOperationViewV1 } from '@idlezero/contracts';

const err = (status: unknown, body: unknown) => Object.assign(new Error('x'), { status, body });
const view = (over: Partial<OwnershipOperationViewV1> = {}): OwnershipOperationViewV1 =>
  ({ v: 1, operationId: '01HZX3K9R5WQ4T8V2B6N7M0P1D', request: 'release', state: 'running', phase: 'tag-issued', resolvableAt: null, ...over });

describe('ownershipRefusalOf — a 409 of the ownership protocol, validated at the boundary', () => {
  it('reads the proof refusal, the ambiguity and the held-operation conflicts', () => {
    expect(ownershipRefusalOf(err(409, { statusCode: 409, message: 'another organization or tool owns this machine now', code: 'readopt-refused', reason: 'other-owner' })))
      .toEqual({ code: 'readopt-refused', message: 'another organization or tool owns this machine now', reason: 'other-owner' });
    expect(ownershipRefusalOf(err(409, { message: 'the app cannot decide who owns this machine — contact support', code: 'ownership-ambiguous' }))?.code).toBe('ownership-ambiguous');
    expect(ownershipRefusalOf(err(409, { message: 'm', code: 'ownership-write-unconfirmed', request: 'readopt', resolvableAt: '2026-10-28T10:00:00.000Z', operationId: 'o' })))
      .toMatchObject({ code: 'ownership-write-unconfirmed', request: 'readopt', resolvableAt: '2026-10-28T10:00:00.000Z' });
  });

  // the standing hostile table (§1.6 author rule 3): each row is not a refusal and stays a generic error
  it.each([
    ['not an error object', 'boom'], ['null', null], ['undefined', undefined], ['a number', 7],
    ['a 500', err(500, { message: 'm', code: 'ownership-ambiguous' })],
    ['a 409 with no body', err(409, undefined)],
    ['a body that is a string', err(409, 'conflict')],
    ['a body that is an array', err(409, [])],
    ['a code this screen does not know', err(409, { message: 'm', code: 'something-else' })],
    ['no code', err(409, { message: 'm' })],
    ['an empty message', err(409, { message: '', code: 'ownership-ambiguous' })],
    ['a blank message', err(409, { message: '   ', code: 'ownership-ambiguous' })],
    ['a message that is a list', err(409, { message: ['a'], code: 'ownership-ambiguous' })],
    ['a code that is not a string', err(409, { message: 'm', code: 7 })],
    ['a readopt-refused with no reason', err(409, { message: 'm', code: 'readopt-refused' })],
    ['a readopt-refused with an invented reason', err(409, { message: 'm', code: 'readopt-refused', reason: 'cosmic-rays' })],
    ['a status given as a string', err('409', { message: 'm', code: 'ownership-ambiguous' })],
  ])('%s → null', (_name, e) => { expect(ownershipRefusalOf(e)).toBeNull(); });

  it('ignores a request or resolvableAt of the wrong shape instead of passing it on', () => {
    const r = ownershipRefusalOf(err(409, { message: 'm', code: 'ownership-write-unconfirmed', request: 'format-disk', resolvableAt: 12 }));
    expect(r).toEqual({ code: 'ownership-write-unconfirmed', message: 'm' });
  });
});

describe('words — one way to say each state', () => {
  const at = Date.parse('2026-10-28T09:00:00Z');
  it('utcClock reads an instant in UTC and refuses garbage', () => {
    expect(utcClock('2026-10-28T14:32:10.000Z')).toBe('14:32 UTC');
    expect(utcClock(null)).toBeNull();
    expect(utcClock('')).toBeNull();
    expect(utcClock('garbled')).toBeNull();
  });
  it('unconfirmedWords: before the time it re-checks after it; after the time it can be re-checked now; unknown time says retry shortly', () => {
    expect(unconfirmedWords('2026-10-28T09:10:00Z', at)).toBe("A change to this VM's tags is not yet confirmed — the app re-checks after 09:10 UTC.");
    expect(unconfirmedWords('2026-10-28T08:00:00Z', at)).toContain('can be re-checked now');
    expect(unconfirmedWords(null, at)).toBe("A change to this VM's tags is not yet confirmed — try again shortly.");
  });
  it('operationWords: running, change-unconfirmed and unfinished', () => {
    expect(operationWords(view(), at)).toMatchObject({ title: 'Ownership change in progress', tone: 'blue', body: 'A release is in progress (phase tag-issued). Re-adopt and Stop managing are paused until it finishes.' });
    expect(operationWords(view({ state: 'change-unconfirmed', resolvableAt: '2026-10-28T09:10:00Z' }), at).body).toContain('re-checks after 09:10 UTC');
    expect(operationWords(view({ request: 'readopt', state: 'unfinished', phase: 'children' }), at).body)
      .toBe('A re-adopt did not finish (stopped at phase children). Retry Re-adopt to resume it, or ask an org-admin to abandon it.');
  });
  it('the operation id never reaches the words', () => {
    for (const state of ['running', 'change-unconfirmed', 'unfinished'] as const) {
      const w = operationWords(view({ state }), at);
      expect(`${w.title} ${w.body}`).not.toContain('01HZX3K9R5WQ4T8V2B6N7M0P1D');
    }
  });
  it('ownership actions are paused exactly where the api answers 409 — and power is never an ownership action', () => {
    // running: both actions
    expect(ownershipActionBlock(view(), 'release', at)).toBe('A release is in progress on this VM — this is paused until it finishes');
    expect(ownershipActionBlock(view(), 'readopt', at)).toContain('in progress');
    // change-unconfirmed: both, until the time the app may settle it (then the request settles it — no 409)
    const unconfirmed = view({ state: 'change-unconfirmed', resolvableAt: '2026-10-28T09:10:00Z' });
    expect(ownershipActionBlock(unconfirmed, 'readopt', at)).toBe("A change to this VM's tags is not yet confirmed — the app re-checks after 09:10 UTC — this is paused until it is settled");
    expect(ownershipActionBlock(unconfirmed, 'release', at)).toContain('not yet confirmed');
    expect(ownershipActionBlock(unconfirmed, 'release', Date.parse('2026-10-28T09:11:00Z'))).toBeNull();
    expect(ownershipActionBlock(view({ state: 'change-unconfirmed', resolvableAt: null }), 'release', at)).toContain('not yet confirmed');
    // unfinished: the OTHER kind is refused (other-kind); the SAME kind resumes, so it stays enabled
    const unfinished = view({ request: 'readopt', state: 'unfinished', phase: 'children' });
    expect(ownershipActionBlock(unfinished, 'release', at)).toBe('An unfinished re-adopt must be finished first — retry it, or ask an org-admin to abandon it');
    expect(ownershipActionBlock(unfinished, 'readopt', at)).toBeNull();
    // none
    expect(ownershipActionBlock(undefined, 'release', at)).toBeNull();
  });
  it('refusalWords: the proof\'s words verbatim; a conflict loses its operation id', () => {
    const verbatim = 'the app cannot decide who owns this machine — contact support';
    expect(refusalWords({ code: 'ownership-ambiguous', message: verbatim })).toBe(verbatim);
    expect(refusalWords({ code: 'ownership-op-in-progress', message: 'release is in progress for this VM (operation 01HZX3K9R5WQ4T8V2B6N7M0P1D)' })).toBe('Release is in progress for this VM');
    expect(refusalWords({ code: 'ownership-op-other-kind', message: 'an unfinished re-adopt must be finished first (operation 01HZX3K9R5WQ4T8V2B6N7M0P1D) — retry it, or ask an org-admin to abandon it' }))
      .toBe('An unfinished re-adopt must be finished first — retry it, or ask an org-admin to abandon it');
  });
});
