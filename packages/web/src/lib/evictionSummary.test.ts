import { describe, expect, it } from 'vitest';
import { boxEvictionSummary, EVICTION_HISTORY_LIMIT } from './evictionSummary';

const NOW = Date.parse('2026-09-19T12:00:00Z');
const at = (daysAgo: number) => new Date(NOW - daysAgo * 86_400_000).toISOString();
const row = (action: string, daysAgo: number, vmId: string | null = '/x/box') => ({ id: `${action}${daysAgo}`, actor: 's', action, detail: null, createdAt: at(daysAgo), vmId });

describe('boxEvictionSummary — one box\'s spot history from the org feed', () => {
  it('counts this box\'s evictions inside 30 days only, and finds its latest recovery', () => {
    const s = boxEvictionSummary([row('evicted', 1), row('recovered', 0.9), row('evicted', 10), row('recovered', 9.9),
      row('evicted', 31), row('evicted', 2, '/x/other'), row('capacity-blocked', 1)], '/x/box', NOW);
    expect(s).toEqual({ evictions30d: 2, atLeast: false, lastRecoveredAt: at(0.9) });
  });

  it('says "at least" ONLY when the page is full and its oldest row is still inside the window', () => {
    const full = Array.from({ length: EVICTION_HISTORY_LIMIT }, (_, i) => row('evicted', i / 100, i === 0 ? '/x/box' : '/x/other'));
    expect(boxEvictionSummary(full, '/x/box', NOW).atLeast).toBe(true);
    // same full page, but reaching back past 30 days: nothing older can be missing, so the count is exact
    const reaching = [...full.slice(1), row('evicted', 45, '/x/other')];
    expect(boxEvictionSummary(reaching, '/x/box', NOW).atLeast).toBe(false);
    // a short page is the whole history
    expect(boxEvictionSummary(full.slice(0, 10), '/x/box', NOW).atLeast).toBe(false);
  });

  it('an empty feed is zero with no recovery — never a default number', () => {
    expect(boxEvictionSummary([], '/x/box', NOW)).toEqual({ evictions30d: 0, atLeast: false, lastRecoveredAt: null });
  });
});
