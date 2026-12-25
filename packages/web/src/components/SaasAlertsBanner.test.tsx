import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { theme, aaContrastResolver } from '../theme';
import { SaasAlertsBanner } from './SaasAlertsBanner';
import type { Alert, AlertsView } from '@idlezero/contracts';

// Mock the whole api module — the banner only touches api.mt.alerts (the mt-namespaced client).
const mtAlerts = vi.fn();
vi.mock('../api', () => ({ api: { mt: { alerts: () => mtAlerts() } } }));

function view(over: Partial<AlertsView> = {}): AlertsView {
  return { asOf: '2026-07-01T00:00:00Z', alerts: [], notCovered: [], ...over };
}

// One representative alert per category/severity — mirrors the real evaluateAlerts shapes.
const budget: Alert = { id: 'budget:breach', severity: 'critical', category: 'budget', title: 'Budget exceeded', detail: 'Spend is 110% of the 120 USD target.' };
const worker: Alert = { id: 'worker:stalled', severity: 'critical', category: 'worker-stalled', title: 'Reconcile worker stalled', detail: 'The control loop is not progressing.' };
const capacity: Alert = { id: 'capacity:v1', severity: 'warning', category: 'capacity', title: 'Spot capacity unavailable', detail: 'A cannot start — no spot capacity.', vmId: 'v1', vmName: 'A' };
const quota: Alert = { id: 'quota:v2', severity: 'warning', category: 'quota', title: 'vCPU quota reached', detail: 'B cannot start — quota exhausted.', vmId: 'v2', vmName: 'B' };
const eviction: Alert = { id: 'eviction:v3', severity: 'info', category: 'eviction', title: 'Recently preempted', detail: 'C was evicted by Azure.', vmId: 'v3', vmName: 'C' };

function renderBanner() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <MantineProvider theme={theme} cssVariablesResolver={aaContrastResolver}>
      <QueryClientProvider client={qc}>
        <SaasAlertsBanner />
      </QueryClientProvider>
    </MantineProvider>,
  );
}

describe('SaasAlertsBanner (SaaS shell, cross-page, on api.mt.alerts)', () => {
  beforeEach(() => mtAlerts.mockReset());

  it('renders nothing when there are no alerts (a healthy org shows no banner)', async () => {
    mtAlerts.mockResolvedValue(view());
    const { container } = renderBanner();
    await waitFor(() => expect(mtAlerts).toHaveBeenCalled());
    expect(container.querySelector('[role="region"]')).toBeNull();
  });

  it('renders nothing until the query resolves (no flash of an empty banner)', async () => {
    // A deferred promise: assert the banner is absent on the FIRST (loading) render, then resolve so teardown
    // is clean (a never-resolving promise would leave an in-flight query and hang the hook).
    let resolve!: (v: AlertsView) => void;
    mtAlerts.mockReturnValue(new Promise<AlertsView>((r) => { resolve = r; }));
    const { container } = renderBanner();
    expect(container.querySelector('[role="region"]')).toBeNull(); // nothing before data arrives
    resolve(view({ alerts: [budget] }));
    await screen.findByRole('region', { name: /active alerts/i }); // and it appears once data lands
  });

  it('ranks alerts critical → warning → info (severity order), regardless of arrival order', async () => {
    // Deliberately out of order in the payload: info, warning, critical.
    mtAlerts.mockResolvedValue(view({ alerts: [eviction, capacity, budget] }));
    renderBanner();
    await screen.findByRole('region', { name: /active alerts/i });
    const titles = screen
      .getAllByText(/Budget exceeded|Spot capacity unavailable|Recently preempted/)
      .map((n) => n.textContent);
    expect(titles[0]).toMatch(/Budget exceeded/); // critical first
    expect(titles[1]).toMatch(/Spot capacity unavailable/); // warning next
    expect(titles[2]).toMatch(/Recently preempted/); // info last
  });

  it('surfaces EVERY category/severity — budget/worker (critical), capacity/quota (warning), eviction (info)', async () => {
    mtAlerts.mockResolvedValue(view({ alerts: [budget, worker, capacity, quota, eviction] }));
    renderBanner();
    await screen.findByRole('region', { name: /active alerts/i });
    // each category chip is labelled (the StatusBadge text) — distinct concepts, never collapsed (DOMAIN §4)
    for (const cat of ['budget', 'worker-stalled', 'capacity', 'quota', 'eviction']) {
      expect(screen.getByText(cat)).toBeInTheDocument();
    }
    // severity word is present as a non-colour signal (WCAG 1.4.1) — critical appears (budget + worker)
    expect(screen.getAllByText('critical').length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText('warning').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText('info')).toBeInTheDocument();
  });

  // ── a11y ──
  it('a11y: the banner is a labelled live region and every dismiss control has an accessible name', async () => {
    mtAlerts.mockResolvedValue(view({ alerts: [budget, capacity] }));
    renderBanner();
    const region = await screen.findByRole('region', { name: /active alerts/i });
    expect(region).toBeInTheDocument();
    expect(region.getAttribute('aria-live')).toBe('polite'); // async-arriving alerts are announced
    // icon-only dismiss buttons expose an accessible name naming the alert (§4.5)
    expect(within(region).getByRole('button', { name: 'Dismiss Budget exceeded' })).toBeInTheDocument();
    expect(within(region).getByRole('button', { name: 'Dismiss Spot capacity unavailable' })).toBeInTheDocument();
  });

  it('a dismissed alert disappears (UI ack) while the others stay', async () => {
    mtAlerts.mockResolvedValue(view({ alerts: [budget, capacity] }));
    renderBanner();
    await screen.findByText('Budget exceeded');
    await userEvent.click(screen.getByRole('button', { name: 'Dismiss Budget exceeded' }));
    await waitFor(() => expect(screen.queryByText('Budget exceeded')).toBeNull());
    expect(screen.getByText('Spot capacity unavailable')).toBeInTheDocument();
  });
});
