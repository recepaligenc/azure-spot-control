import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';

vi.mock('../api', () => ({
  api: {
    mt: { members: vi.fn(), platformOrgs: vi.fn(), systemHealth: vi.fn().mockRejectedValue(new Error('not under test here')) },
    // the console now embeds the PlatformBilling panel — a quiet default keeps these org-table tests focused
    platformBilling: { subscriptions: vi.fn(async () => ({ subscriptions: [], summary: {} })), invoices: vi.fn(), cancel: vi.fn(), reconcile: vi.fn() },
  },
}));
import { api } from '../api';
import { SaasMembers } from './SaasMembers';
import { SaasRoles } from './SaasRoles';
import { SaasPlatform } from './SaasPlatform';

const mt = api.mt as unknown as { members: ReturnType<typeof vi.fn>; platformOrgs: ReturnType<typeof vi.fn> };
const render1 = (ui: React.ReactElement) => render(<MantineProvider>{ui}</MantineProvider>);
afterEach(() => vi.clearAllMocks());

describe('SaasMembers', () => {
  it('renders members; admin sees the Invite action', async () => {
    mt.members.mockResolvedValueOnce([{ id: 'm1', name: 'Ada Dev', scope: 'Engineering', role: 'Admin', status: 'active' }]);
    render1(<SaasMembers role="admin" />);
    expect(await screen.findByText('Ada Dev')).toBeTruthy();
    expect(screen.getByRole('button', { name: /invite member/i })).toBeTruthy();
  });

  it('auditor sees members read-only (NO invite button — RBAC-shaped)', async () => {
    mt.members.mockResolvedValueOnce([{ id: 'm1', name: 'Ada Dev', scope: 'Engineering', role: 'Admin', status: 'active' }]);
    render1(<SaasMembers role="auditor" />);
    expect(await screen.findByText('Ada Dev')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /invite/i })).toBeNull();
  });

  it('empty + error states', async () => {
    mt.members.mockResolvedValueOnce([]);
    const { unmount } = render1(<SaasMembers role="admin" />);
    expect(await screen.findByText(/No members yet/i)).toBeTruthy();
    unmount();
    mt.members.mockRejectedValueOnce(new Error('x'));
    render1(<SaasMembers role="admin" />);
    expect(await screen.findByText(/Couldn’t load members/i)).toBeTruthy();
  });
});

describe('SaasRoles (static RBAC reference)', () => {
  it('renders the capability matrix with all four roles', () => {
    render1(<SaasRoles />);
    expect(screen.getByText('Capability')).toBeTruthy();
    expect(screen.getByText(/Start \/ stop \/ wake boxes/i)).toBeTruthy();
    expect(screen.getByText('Operator')).toBeTruthy();
    expect(screen.getByText('Auditor')).toBeTruthy();
  });
});

describe('SaasPlatform (platform-operator console)', () => {
  it('lists orgs with spend + state + a suspend action, and the break-glass framing', async () => {
    mt.platformOrgs.mockResolvedValueOnce([
      { id: 'o1', name: 'Acme', boxes: 16, spend: 1284, currency: 'USD', state: 'active' },
    ]);
    render1(<SaasPlatform />);
    expect(await screen.findByText('Acme')).toBeTruthy();
    expect(screen.getByText(/break-glass/i)).toBeTruthy();
    expect(screen.getByRole('button', { name: /suspend/i })).toBeTruthy();
  });

  it('error state', async () => {
    mt.platformOrgs.mockRejectedValueOnce(new Error('forbidden'));
    render1(<SaasPlatform />);
    expect(await screen.findByText(/Couldn’t load orgs/i)).toBeTruthy();
  });
});
