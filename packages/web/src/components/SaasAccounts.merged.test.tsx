import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { CloudConnectionV1 } from '@idlezero/contracts';

// UI redesign wave 7 (Mock 2): ONE Cloud accounts list — Azure accounts and AWS connections — each card with its
// health, its one-line consequence and its action; selecting an account opens its pages as tabs. Happy paths only.
vi.mock('../api', () => ({
  api: {
    azureInteractive: { status: vi.fn().mockResolvedValue({ enabled: false, connections: [] }) },
    cloudConnections: {
      list: vi.fn(),
      readiness: vi.fn().mockResolvedValue({ aws: { configured: true, reason: null }, gcp: { configured: false, reason: 'issuer-unconfigured' } }),
      inventory: vi.fn(),
    },
    mt: {
      accounts: Object.assign(vi.fn(), { recheck: vi.fn() }),
      permissions: vi.fn().mockResolvedValue([]),
      eventSources: { list: vi.fn().mockResolvedValue([]) },
      express: { availability: vi.fn() },
    },
  },
}));
import { api } from '../api';
import type { MtAccount } from '../api';
import { SaasAccounts } from './SaasAccounts';

const tag = { key: 'spotOrg' as const, value: 'o1' };
const at = '2026-12-01T09:00:00.000Z';
function awsConnection(over: Partial<CloudConnectionV1> = {}): CloudConnectionV1 {
  return {
    id: 'c1', name: 'aws-prod', provider: 'aws', scopeId: '123456789012', regions: ['eu-central-1'], status: 'connected', generation: 1,
    createdAt: at, verifiedAt: at, firstInventoryAt: at, errorCode: null,
    capabilities: { inventory: true, power: true, cost: false, automation: true },
    awsControl: { status: 'verified', ownershipTag: tag, verifiedAt: at },
    awsBilling: { status: 'trust-verified', ownershipTag: tag, trustVerifiedAt: at, verification: 'trust-only' },
    awsSchedule: { status: 'verified', ownershipTag: tag, verifiedAt: at },
    ...over,
  };
}
const azure = (over: Partial<MtAccount>): MtAccount => ({ id: 'az1', cloud: 'azure', name: 'acme-prod', identity: 'sp', health: 'healthy', healthDetail: 'Healthy', tier: 'power', healthStatus: 'ok', ...over });

function renderAccounts() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(<QueryClientProvider client={qc}><MantineProvider><SaasAccounts role="admin" /></MantineProvider></QueryClientProvider>);
}
const card = (name: string) => screen.getByText(name).closest('li')!;

beforeEach(() => {
  window.history.replaceState({}, '', '/accounts');
  vi.mocked(api.mt.accounts).mockResolvedValue([
    azure({ id: 'az1', name: 'acme-prod' }),
    azure({ id: 'az2', name: 'contoso-dev', health: 'down', healthStatus: 'secret-expired' }),
  ]);
  vi.mocked(api.cloudConnections.list).mockResolvedValue([
    awsConnection(),
    awsConnection({ id: 'c2', name: 'staging', awsBilling: undefined }),
  ]);
});
afterEach(() => vi.clearAllMocks());

describe('the merged Cloud accounts list (UI redesign wave 7)', () => {
  it('lists Azure and AWS accounts together, each with its health, consequence and the right action — no live provider call', async () => {
    renderAccounts();
    const list = await screen.findByRole('region', { name: 'Cloud account connections' });
    await within(list).findByText('staging');

    expect(within(card('acme-prod')).getByText('connected')).toBeInTheDocument();
    expect(within(card('acme-prod')).getByText('Passed its last access check')).toBeInTheDocument();
    expect(within(card('acme-prod')).getByRole('button', { name: 'Manage acme-prod' })).toBeInTheDocument();

    expect(within(card('contoso-dev')).getByText('broken: secret expired')).toBeInTheDocument();
    expect(within(card('contoso-dev')).getByText('Secret expired, so machines can’t be managed')).toBeInTheDocument();
    expect(within(card('contoso-dev')).getByRole('button', { name: 'Fix contoso-dev' })).toBeInTheDocument();

    expect(within(card('aws-prod')).getByText('connected')).toBeInTheDocument();
    expect(within(card('aws-prod')).getByRole('button', { name: 'Open aws-prod' })).toBeInTheDocument();
    expect(within(card('staging')).getByText('attention: cost access missing')).toBeInTheDocument();
    expect(within(card('staging')).getByText('Machines work, but cost won’t show')).toBeInTheDocument();
    expect(within(card('staging')).getByRole('button', { name: 'Fix staging' })).toBeInTheDocument();

    // The page reads saved records only: never the live inventory check.
    expect(api.cloudConnections.inventory).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Connect Microsoft account' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Connect AWS account' })).toBeEnabled();
  });

  it('/accounts?cloud=aws opens the list filtered to AWS', async () => {
    window.history.replaceState({}, '', '/accounts?cloud=aws');
    renderAccounts();
    const list = await screen.findByRole('region', { name: 'Cloud account connections' });
    await within(list).findByText('aws-prod');
    expect(screen.getByRole('radio', { name: 'AWS' })).toBeChecked();
    expect(within(list).queryByText('acme-prod')).toBeNull();
  });

  it('an AWS account opens its health checks and its AWS setup as tabs', async () => {
    renderAccounts();
    await userEvent.click(await screen.findByRole('button', { name: 'Fix staging' }));
    const pages = screen.getByRole('tablist', { name: 'Account pages' });
    expect(within(pages).getByRole('tab', { name: 'Health checks' })).toHaveAttribute('aria-selected', 'true');
    const checks = screen.getByRole('table', { name: 'AWS account checks' });
    expect(within(checks).getByText('Billing access (tagged cost)')).toBeInTheDocument();
    expect(within(checks).getByText('not prepared')).toBeInTheDocument();
    await userEvent.click(within(pages).getByRole('tab', { name: 'AWS setup and controls' }));
    expect(await screen.findByRole('heading', { name: 'AWS connections' })).toBeInTheDocument();
    expect(api.cloudConnections.inventory).not.toHaveBeenCalled();
  });

  it('an Azure account opens its health checks, permissions and event sources as tabs', async () => {
    renderAccounts();
    await userEvent.click(await screen.findByRole('button', { name: 'Open acme-prod' }));
    const pages = screen.getByRole('tablist', { name: 'Account pages' });
    expect(within(pages).getAllByRole('tab').map((t) => t.textContent)).toEqual(['Health checks', 'Permissions', 'Event sources']);
    expect(screen.getByRole('button', { name: 'Verify now' })).toBeInTheDocument();
    await userEvent.click(within(pages).getByRole('tab', { name: 'Permissions' }));
    expect(await screen.findByText('No permissions to show.')).toBeInTheDocument();
    expect(api.mt.permissions).toHaveBeenCalledWith('az1');
    await userEvent.click(within(pages).getByRole('tab', { name: 'Event sources' }));
    expect(api.mt.eventSources.list).toHaveBeenCalled();
  });
});
