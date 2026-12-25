import { afterEach, describe, expect, it } from 'vitest';
import { migrateLegacyStorage } from './legacyStorage';

const KEYS = [
  { area: 'sessionStorage', from: 'spotctl.create.draft.v1', to: 'idlezero.create.draft.v1' },
  { area: 'localStorage', from: 'spotctl.create.journal.v1', to: 'idlezero.create.journal.v1' },
  { area: 'localStorage', from: 'spotctl.templates.dismissedAttempts.v1', to: 'idlezero.templates.dismissedAttempts.v1' },
  { area: 'localStorage', from: 'spot.navRail', to: 'idlezero.navRail' },
  { area: 'localStorage', from: 'spot.debug', to: 'idlezero.debug' },
] as const;

// Odd spacing on purpose: the value must be carried byte for byte, not parsed and written again.
const OLD = '{ "v":1,  "name":"devbox" }';

afterEach(() => {
  sessionStorage.clear();
  localStorage.clear();
});

describe('migrateLegacyStorage — values saved before the rename are still found after it', () => {
  it.each(KEYS)('moves $from to $to in $area, unchanged, and the old key is gone', ({ area, from, to }) => {
    window[area].setItem(from, OLD);
    migrateLegacyStorage();
    expect(window[area].getItem(to)).toBe(OLD);
    expect(window[area].getItem(from)).toBeNull();
    expect(sessionStorage.length + localStorage.length).toBe(1); // nothing landed in the other storage area
  });

  it.each(KEYS)('keeps an existing $to value and still removes $from', ({ area, from, to }) => {
    window[area].setItem(from, OLD);
    window[area].setItem(to, 'new');
    migrateLegacyStorage();
    expect(window[area].getItem(to)).toBe('new');
    expect(window[area].getItem(from)).toBeNull();
  });

  it('nothing stored → nothing happens', () => {
    migrateLegacyStorage();
    expect(sessionStorage.length + localStorage.length).toBe(0);
  });

  it('a second call changes nothing', () => {
    for (const { area, from } of KEYS) window[area].setItem(from, OLD);
    migrateLegacyStorage();
    const after = [{ ...sessionStorage }, { ...localStorage }];
    migrateLegacyStorage();
    expect([{ ...sessionStorage }, { ...localStorage }]).toEqual(after);
  });
});
