import { describe, expect, it } from 'vitest';
import { interactiveReadiness, stateForStatus } from './interactiveReadiness';

const row = (ev: Parameters<typeof interactiveReadiness>[0], key: 'list' | 'power') =>
  interactiveReadiness(ev).find((r) => r.key === key)!;

describe('interactiveReadiness — a check proves exactly the call it made', () => {
  it('nothing checked yet says so, and never guesses', () => {
    expect(row({}, 'list').state).toBe('unknown');
    expect(row({}, 'power').state).toBe('unknown');
    expect(row({}, 'power').detail).toMatch(/never claim this before you try/);
  });

  it('a successful list proves LISTING — and says an empty one counts', () => {
    const r = row({ list: { state: 'ok', at: '2026-09-25T10:00:00Z' } }, 'list');
    expect(r.state).toBe('ok');
    expect(r.detail).toMatch(/empty list proves this too/);
  });

  it('a successful list NEVER upgrades the power row — the write is its own proof', () => {
    expect(row({ list: { state: 'ok', at: '2026-09-25T10:00:00Z' } }, 'power').state).toBe('unknown');
  });

  it('DENIED and FAILED are different answers, and only one names a role', () => {
    const denied = row({ list: { state: 'denied', at: '2026-09-25T10:00:00Z' } }, 'list');
    expect(denied.state).toBe('denied');
    expect(denied.detail).toMatch(/needs at least Reader/);

    const failed = row({ list: { state: 'failed', at: '2026-09-25T10:00:00Z', detail: 'network timeout' } }, 'list');
    expect(failed.state).toBe('failed');
    expect(failed.detail).toMatch(/not the same as being refused/);
    expect(failed.detail).not.toMatch(/Reader|Contributor/);   // a timeout must never prescribe a grant
  });

  it('a power refusal names the write role; a power failure does not', () => {
    expect(row({ power: { state: 'denied', at: '2026-09-25T10:00:00Z' } }, 'power').detail).toMatch(/Virtual Machine Contributor/);
    const f = row({ power: { state: 'failed', at: '2026-09-25T10:00:00Z', detail: 'gateway error' } }, 'power');
    expect(f.detail).toMatch(/not a permission answer/);
    expect(f.detail).not.toMatch(/Contributor/);
  });

  it('an accepted power request claims ACCEPTANCE, not completion', () => {
    expect(row({ power: { state: 'ok', at: '2026-09-25T10:00:00Z' } }, 'power').detail).toMatch(/completion is still reported separately/);
  });

  it('an unusable timestamp degrades to a phrase, never to "Invalid Date"', () => {
    expect(row({ list: { state: 'ok', at: 'not-a-date' } }, 'list').detail).toMatch(/a moment ago/);
  });

  it('only 403 means DENIED — every other failure is an unfinished question', () => {
    expect(stateForStatus(403)).toBe('denied');
    for (const s of [0, 401, 404, 408, 429, 500, 502, 503, 504]) expect(stateForStatus(s)).toBe('failed');
  });
});

/**
 * ROUND-10 REVIEW: five defects in the first implementation. These pin the two that live in this module.
 */
describe('an EXPIRED authorization is not a permission denial', () => {
  it('a 403 carrying azure-reauth-required is RECONNECT, not denied', () => {
    expect(stateForStatus(403, 'azure-reauth-required')).toBe('reconnect');
  });

  it('a plain 403 is still denied, and the code only matters when it is the reauth one', () => {
    expect(stateForStatus(403)).toBe('denied');
    expect(stateForStatus(403, 'something-else')).toBe('denied');
  });

  it('the reconnect rows say it is NOT about permissions, and name no role', () => {
    for (const key of ['list', 'power'] as const) {
      const r = interactiveReadiness({ [key]: { state: 'reconnect', at: '2026-09-25T10:00:00Z' } })
        .find((x) => x.key === key)!;
      expect(r.state).toBe('reconnect');
      expect(r.detail).toMatch(/says nothing about your Azure permissions/);
      expect(r.detail).not.toMatch(/Reader|Contributor/);
    }
  });
});

it('a disappeared server connection requires reconnect, not a permission change', () => {
  expect(stateForStatus(403, 'azure-connection-unavailable')).toBe('reconnect');
});
