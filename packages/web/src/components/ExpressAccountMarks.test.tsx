import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import { providerResultLine, type ExpressProviderResultV1, type MtAccountExpressStatusV1 } from '@idlezero/contracts';
import type { MtAccount } from '../api';
import type { ExpressAvailabilityV1 } from '@idlezero/contracts';
import { EXPRESS_NEW_CONNECTION_TEXT, EXPRESS_UPDATE_TEXT, ExpressAccountMarks, expressMark } from './ExpressAccountMarks';

const SUB = 'dddddddd-1111-2222-3333-444444444444';
const status = (over: Partial<MtAccountExpressStatusV1> = {}): MtAccountExpressStatusV1 => ({ installedManifestVersion: 2, currentManifestVersion: 2,
  permissionsNeedUpdate: false, updateRequiresNewConnection: false, providers: [], providerActionNeeded: false, ...over });
const account = (express?: MtAccountExpressStatusV1): MtAccount => ({ id: 'a1', name: 'Work Azure', cloud: 'azure', identity: 'Microsoft application', health: 'healthy',
  healthDetail: '', tier: '—', source: 'express-app', subscriptionId: SUB, scopeRg: 'production', ...(express ? { express } : {}) });
const ui = (a: MtAccount, onReauthorize = vi.fn(), canManage = true) => {
  render(<MantineProvider><ExpressAccountMarks account={a} onReauthorize={onReauthorize} canManage={canManage}/></MantineProvider>);
  return onReauthorize;
};
const result = (over: Partial<ExpressProviderResultV1>): ExpressProviderResultV1 => ({ namespace: 'Microsoft.Network', subscriptionId: SUB, observedState: 'NotRegistered',
  outcome: 'refused-forbidden', dispatch: 'sent', observedAt: '2026-10-08T10:00:00Z', observedBy: 'administrator', unresolvedRefusal: 'refused-forbidden', ...over });

describe('GRANT-1 W4 — accounts-screen marks for an express account', () => {
  it('an account on the older permission set says so and offers the existing re-authorization', async () => {
    const a = account(status({ installedManifestVersion: 1, permissionsNeedUpdate: true }));
    expect(expressMark(a)).toBe('update');
    const reauthorize = ui(a);
    expect(screen.getByText('Permissions need updating')).toBeVisible();
    expect(screen.getByText(EXPRESS_UPDATE_TEXT)).toBeVisible();
    // 5W2-N5: it describes the permissions confirmed NOW (the server also reports v1 when the recorded set belongs to an
    // earlier credential), never when the connection was made.
    expect(EXPRESS_UPDATE_TEXT).toBe('This connection’s confirmed permissions do not include creating and deleting boxes or registering Azure resource providers. An Azure administrator signs in again and approves the current permissions.');
    expect(EXPRESS_UPDATE_TEXT).not.toMatch(/was made|made before|before the app/i);
    await userEvent.click(screen.getByRole('button', { name: 'Update permissions for Work Azure' }));
    expect(reauthorize).toHaveBeenCalledExactlyOnceWith(a);
  });

  it('a whole-subscription account is told to connect again, with no re-authorize button (it cannot help)', () => {
    const a = account(status({ installedManifestVersion: 1, permissionsNeedUpdate: true, updateRequiresNewConnection: true }));
    expect(expressMark(a)).toBe('new-connection');
    ui(a);
    expect(screen.getByText('Permissions need updating')).toBeVisible();
    expect(screen.getByText(EXPRESS_NEW_CONNECTION_TEXT)).toBeVisible();
    expect(EXPRESS_NEW_CONNECTION_TEXT).toBe('This connection covers a whole subscription. The current permissions are granted inside one resource group: connect again and choose a resource group.');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('an unfinished provider registration shows "Azure setup incomplete" with each provider line and "Finish Azure setup"', async () => {
    const providers = [result({ namespace: 'Microsoft.Compute', observedState: 'Registered', outcome: 'registered', dispatch: 'none', unresolvedRefusal: null }), result({})];
    const a = account(status({ providers, providerActionNeeded: true }));
    expect(expressMark(a)).toBe('setup-incomplete');
    const reauthorize = ui(a);
    expect(screen.getByText('Azure setup incomplete')).toBeVisible();
    for (const p of providers) expect(screen.getByText(providerResultLine(p))).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'Finish Azure setup for Work Azure' }));
    expect(reauthorize).toHaveBeenCalledOnce();
  });

  it('a provider never observed is said to have no recorded status — never "not registered"', () => {
    ui(account(status({ providers: [], providerActionNeeded: true })));
    expect(screen.getByText('Microsoft.Compute: no status recorded yet.')).toBeVisible();
    expect(screen.getByText('Microsoft.Network: no status recorded yet.')).toBeVisible();
    expect(screen.queryByText(/is not registered/)).toBeNull();
  });

  it('shows nothing for an up-to-date account, a non-express account, or while a provider is simply registering', () => {
    expect(expressMark(account(status()))).toBeNull();
    expect(expressMark(account())).toBeNull();
    render(<MantineProvider><ExpressAccountMarks account={account(status())}/></MantineProvider>);
    expect(screen.queryByRole('group')).toBeNull();
    expect(screen.queryByText(/Permissions need updating|Azure setup incomplete/)).toBeNull();
  });

  it('a role that may not manage sees the mark but no action', () => {
    ui(account(status({ installedManifestVersion: 1, permissionsNeedUpdate: true })), vi.fn(), false);
    expect(screen.getByText('Permissions need updating')).toBeVisible();
    expect(screen.queryByRole('button')).toBeNull();
  });
});

describe('LIVE-F6 — the row says BEFORE the click that automatic setup is not available on this server', () => {
  const needsUpdate = () => account(status({ installedManifestVersion: 1, permissionsNeedUpdate: true }));
  const setupIncomplete = () => account(status({ providerActionNeeded: true }));
  const withAvailability = (a: MtAccount, availability: ExpressAvailabilityV1 | null) => {
    const onReauthorize = vi.fn();
    render(<MantineProvider><ExpressAccountMarks account={a} onReauthorize={onReauthorize} availability={availability}/></MantineProvider>);
    return onReauthorize;
  };
  const HINTS = {
    'permission-grants-disabled': 'Automatic Azure permissions are turned off on this server. Ask the application administrator to turn them on, then reload this page.',
    'configuration-required': 'Microsoft sign-in is not configured on this server yet. Ask the application administrator to complete the setup, then reload this page.',
    'credential-storage-unavailable': 'This server cannot store Azure credentials right now. Ask the application administrator to check the credential storage, then reload this page.',
  } as const;

  it('stays enabled, with no hint, when the server says it is ready', async () => {
    const onReauthorize = withAvailability(needsUpdate(), { ready: true, reason: 'ready' });
    const button = screen.getByRole('button', { name: 'Update permissions for Work Azure' });
    expect(button).toBeEnabled();
    expect(button).not.toHaveAttribute('aria-describedby');
    for (const hint of Object.values(HINTS)) expect(screen.queryByText(hint)).toBeNull();
    await userEvent.click(button);
    expect(onReauthorize).toHaveBeenCalledOnce();
  });

  it.each(Object.entries(HINTS))('%s: the button is disabled (not hidden), keeps its name, and the exact hint is wired with aria-describedby', async (reason, hint) => {
    const onReauthorize = withAvailability(needsUpdate(), { ready: false, reason: reason as ExpressAvailabilityV1['reason'] });
    const button = screen.getByRole('button', { name: 'Update permissions for Work Azure' });
    expect(button).toBeDisabled();
    const note = screen.getByText(hint);
    expect(note).toBeVisible();
    expect(button).toHaveAttribute('aria-describedby', note.id);
    expect(button).toHaveAccessibleDescription(hint);
    await userEvent.click(button);
    expect(onReauthorize).not.toHaveBeenCalled();
  });

  it('the "Finish Azure setup" button is gated the same way', () => {
    withAvailability(setupIncomplete(), { ready: false, reason: 'permission-grants-disabled' });
    expect(screen.getByRole('button', { name: 'Finish Azure setup for Work Azure' })).toBeDisabled();
    expect(screen.getByText(HINTS['permission-grants-disabled'])).toBeVisible();
  });

  it('unknown availability (still loading, or the request failed) keeps today\'s behaviour: enabled, no hint', () => {
    withAvailability(needsUpdate(), null);
    expect(screen.getByRole('button', { name: 'Update permissions for Work Azure' })).toBeEnabled();
  });

  it('adds no hint where there is no button (no permission to manage, or a whole-subscription account)', () => {
    render(<MantineProvider><ExpressAccountMarks account={needsUpdate()} onReauthorize={vi.fn()} canManage={false} availability={{ ready: false, reason: 'configuration-required' }}/></MantineProvider>);
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByText(HINTS['configuration-required'])).toBeNull();
  });
});
