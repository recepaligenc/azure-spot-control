import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import { drainVerdict, reconcileVerdict } from './PlatformHealth';
import { vi } from 'vitest';
vi.mock('../api', () => ({ api: { mt: { systemHealth: vi.fn() } } }));
import { api } from '../api';
import { PlatformHealth } from './PlatformHealth';

const rec = (over = {}) => ({ lastRunAt: '2026-09-19T10:00:00Z', ageSeconds: 30, stale: false, lastRunOk: true, runsLastHour: 60, expectedRunsPerHour: 60, errors: [], ...over });
const drain = (over = {}) => ({ verdict: 'running' as const, intervalSeconds: 60, lastRunAt: '2026-09-19T10:00:00Z', ageSeconds: 10, lastRunOk: true, running: false, drained: 0, parked: 0, awaitingCapability: 0, errors: [], ...over });

describe('verdicts claim only what the evidence supports', () => {
  it('reconcile: stalled beats a failed pass, a failed pass beats running, and no pass yet is not a fault', () => {
    expect(reconcileVerdict(rec({ stale: true, lastRunOk: false })).label).toBe('Stalled');
    expect(reconcileVerdict(rec({ lastRunOk: false })).label).toBe('Last pass failed');
    expect(reconcileVerdict(rec()).label).toBe('Running');
    expect(reconcileVerdict(rec({ lastRunAt: null })).color).toBe('gray');
  });
  it('drain: four distinct states, a test-mode process is gray not red, and an older server says it does not report', () => {
    expect(drainVerdict(drain()).label).toBe('Running');
    expect(drainVerdict(drain({ lastRunOk: false })).label).toBe('Last pass failed');
    expect(drainVerdict(drain({ verdict: 'stalled' })).color).toBe('red');
    expect(drainVerdict(drain({ verdict: 'idle-no-database' })).color).toBe('orange');
    expect(drainVerdict(drain({ verdict: 'not-started' })).color).toBe('gray');
    expect(drainVerdict(undefined).label).toBe('Not reported');
  });
});

describe('a stall is the loudest thing on the section', () => {
  it('a stalled drain raises "Needs attention" naming it; a healthy snapshot raises nothing', async () => {
    const sh = (api.mt as unknown as { systemHealth: ReturnType<typeof vi.fn> }).systemHealth;
    const base = { reconcile: rec(), fleet: { managedVms: 1, running: 1, evictions24h: 0, capacityBlocked: 0, quotaBlocked: 0 }, asOf: '2026-09-19T10:00:00Z' };
    sh.mockResolvedValueOnce({ ...base, eventDrain: drain({ verdict: 'stalled' }) });
    const { unmount } = render(<MantineProvider><PlatformHealth /></MantineProvider>);
    expect(await screen.findByText('Needs attention')).toBeTruthy();
    expect(screen.getByText(/The event drain is stalled/)).toBeTruthy();
    unmount();
    sh.mockResolvedValueOnce({ ...base, eventDrain: drain() });
    render(<MantineProvider><PlatformHealth /></MantineProvider>);
    expect(await screen.findByText('Reconcile worker')).toBeTruthy();
    expect(screen.queryByText('Needs attention')).toBeNull();
  });
});
