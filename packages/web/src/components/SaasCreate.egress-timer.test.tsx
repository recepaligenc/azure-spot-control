// Regression guard for `flakeFinding_web_suite_2026_07_19` — the long-standing "every test passed but
// the run exits 1" flake. Root cause (confirmed 2026-07-23): SaasCreate's last-resort egress lookup armed
// a 3s `setTimeout(() => ctrl.abort())` and cleared it only AFTER `await fetch(...)`. A REJECTED fetch —
// which is the DEFAULT stub in every wizard suite (`vi.stubGlobal('fetch', … throw …)`) — skipped that
// `clearTimeout` entirely, leaving a live timer that fired `abort()` after jsdom had torn the environment
// down. Nothing failed; only the exit code changed, and which file lost the race varied with CPU load,
// which is why it read as a mysterious load-dependent flake for weeks.
//
// This asserts the INVARIANT rather than the symptom: after the lookup rejects and the component is gone,
// the wizard must leave NO pending timer behind. It fails against the pre-fix code (one stray timer) and
// passes against the fix (`clearTimeout` in a `finally`, plus abort-on-unmount).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';

vi.mock('../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api')>()),
  api: {
    // `ip: null` is the "server could not see a public egress" case, which is exactly what makes the
    // wizard fall through to the browser-side ipify lookup this test is about.
    myIp: vi.fn(async () => ({ ip: null })),
    billing: { me: vi.fn(async () => ({ planTier: 'standard', status: 'active', entitlement: { maxServers: 5, maxUsers: 10 }, canGrow: true, reason: 'active', usage: { users: 1, servers: 1 } })) },
    mt: {
      // UI-F-008: the wizard reads the verified domains for the wake address; the contract answers a list (empty here).
      domains: vi.fn(async () => []), settings: vi.fn(), accounts: vi.fn(async () => []),
      // D13 group C — the spot-capacity hint is advisory and must not disturb the egress-autofill timing tests.
      vms: { create: vi.fn(), placement: vi.fn(() => Promise.reject(new Error('not under test here'))) },
      cost: Object.assign(vi.fn(), { estimate: vi.fn(async () => ({ runningMonthly: 40, idleMonthly: 12, currency: 'USD', status: 'ok', asOf: '' })) }),
    },
  },
}));
import { SaasCreate } from './SaasCreate';

const fetchMock = vi.fn(async () => { throw new Error('network disabled in tests'); });
vi.stubGlobal('fetch', fetchMock);

afterEach(() => {
  vi.useRealTimers(); // never leak fake timers into a sibling file
  vi.clearAllMocks();
  sessionStorage.clear();
});

describe('SaasCreate — egress lookup leaves no timer behind (flake regression)', () => {
  it('a REJECTED ipify lookup clears its abort timer, so nothing can fire after teardown', async () => {
    vi.useFakeTimers();
    const { unmount } = render(<MantineProvider><SaasCreate role="admin" /></MantineProvider>);

    // Let the effect run to completion: api.myIp resolves with no public ip, the wizard falls through to
    // fetch(), fetch rejects. advanceTimersByTimeAsync also drains the microtask queue between ticks, so
    // the `finally` that clears the abort timer has definitely executed by the time we assert.
    await vi.advanceTimersByTimeAsync(0);

    // Unmount FIRST so every well-behaved effect cleanup (e.g. the debounced cost estimate, which already
    // clears its own timer) has released its timer. Whatever is still pending after this is a genuine leak.
    unmount();
    await vi.advanceTimersByTimeAsync(0);

    expect(fetchMock).toHaveBeenCalled();      // the path under test really ran
    expect(vi.getTimerCount()).toBe(0);        // pre-fix: 1 — the orphaned 3s abort timer
  });
});
