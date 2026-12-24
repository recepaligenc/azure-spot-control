import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';

vi.mock('../api', () => ({
  api: {
    cloudConnections: { list: vi.fn().mockResolvedValue([]), readiness: vi.fn().mockResolvedValue({ aws: { configured: false, reason: 'vendor-unconfigured' }, gcp: { configured: false, reason: 'issuer-unconfigured' } }) }, mt: { notifications: vi.fn(), activity: vi.fn(), accounts: vi.fn() } },
}));
import { api } from '../api';
import { SaasNotifications } from './SaasNotifications';
import { SaasActivity } from './SaasActivity';
import { SaasAccounts } from './SaasAccounts';

const mt = api.mt as unknown as { notifications: ReturnType<typeof vi.fn>; activity: ReturnType<typeof vi.fn>; accounts: ReturnType<typeof vi.fn> };
const render1 = (ui: React.ReactElement) => render(<MantineProvider>{ui}</MantineProvider>);
afterEach(() => vi.clearAllMocks());

describe('SaasNotifications', () => {
  it('renders pushed events', async () => {
    const at = new Date(Date.now() - 5 * 60_000).toISOString(); // the real feed sends an ISO instant
    mt.notifications.mockResolvedValueOnce([{ id: 'n1', kind: 'idle', text: 'ml-train will sleep in 5 min', at }]);
    render1(<SaasNotifications />);
    expect(await screen.findByText(/ml-train will sleep/i)).toBeTruthy();
    expect(screen.getByText('idle')).toBeTruthy(); // category shown as a visible badge (a11y, not emoji-only)
    // shown relative, never as the raw instant (2026-09-19: the real server's "2026-09-19T08:12:03.123Z" was printed)
    expect(screen.getByText('5m ago').getAttribute('datetime')).toBe(at);
    expect(screen.queryByText(at)).toBeNull();
  });
  it('empty + error states', async () => {
    mt.notifications.mockResolvedValueOnce([]);
    const { unmount } = render1(<SaasNotifications />);
    expect(await screen.findByText(/No notifications/i)).toBeTruthy();
    unmount();
    mt.notifications.mockRejectedValueOnce(new Error('x'));
    render1(<SaasNotifications />);
    expect(await screen.findByText(/Couldn’t load notifications/i)).toBeTruthy();
  });
});

describe('SaasActivity', () => {
  it('renders the real activity-feed rows (actor/action/target from /mt/activity)', async () => {
    const at = new Date(Date.now() - 2 * 60_000).toISOString();
    mt.activity.mockResolvedValueOnce([{ id: 'a1', at, actor: 'Sam Ops', action: 'stop', target: 'web-eu' }]);
    render1(<SaasActivity />);
    expect(await screen.findByText('Sam Ops')).toBeTruthy();
    expect(screen.getByText('web-eu')).toBeTruthy();
    expect(screen.getByText('Stopped').getAttribute('title')).toBe('stop'); // plain words, the server's code kept as title
    expect(screen.getByText('2m ago').getAttribute('datetime')).toBe(at);
    expect(screen.queryByText(at)).toBeNull();
  });
  it('an unparseable time is shown as it came, never as "NaN… ago"', async () => {
    mt.activity.mockResolvedValueOnce([{ id: 'a1', at: 'garbled', actor: 'x', action: 'stop', target: 'y' }]);
    render1(<SaasActivity />);
    expect(await screen.findByText('garbled')).toBeTruthy();
    expect(screen.queryByText(/NaN/)).toBeNull();
  });
  it('error state', async () => {
    mt.activity.mockRejectedValueOnce(new Error('x'));
    render1(<SaasActivity />);
    expect(await screen.findByText(/Couldn’t load activity/i)).toBeTruthy();
  });
  it('empty state (no rows)', async () => {
    mt.activity.mockResolvedValueOnce([]);
    render1(<SaasActivity />);
    expect(await screen.findByText(/No activity\./i)).toBeTruthy();
  });
});

describe('SaasAccounts', () => {
  it('renders accounts with cloud + health badges', async () => {
    mt.accounts.mockResolvedValueOnce([
      { id: 'ac1', cloud: 'azure', name: 'acme-prod', identity: 'WIF', health: 'healthy', healthDetail: 'Healthy', tier: 'power + wake' },
    ]);
    render1(<SaasAccounts />);
    expect(await screen.findByText('acme-prod')).toBeTruthy();
    expect(screen.getByText('connected')).toBeTruthy(); // one state vocabulary (concept A chip)
    expect(screen.getByText('azure')).toBeTruthy();
  });
  it('empty state', async () => {
    mt.accounts.mockResolvedValueOnce([]);
    render1(<SaasAccounts />);
    expect(await screen.findByText(/No Azure automation accounts connected/i)).toBeTruthy();
  });
});
