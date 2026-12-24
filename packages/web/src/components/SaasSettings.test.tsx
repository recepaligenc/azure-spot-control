import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import { Notifications, cleanNotifications } from '@mantine/notifications';

vi.mock('../api', () => ({ api: { mt: { settings: vi.fn(), settingsSet: vi.fn() } } }));
// The SSH tab's panel is separately tested (SshKeysPanel.test.tsx) — stub it here so these tests stay
// focused on the settings state-model + the tab chrome.
vi.mock('./SshKeysPanel', () => ({ SshKeysPanel: () => <div data-testid="ssh-panel-stub">ssh keys panel</div> }));
import { api } from '../api';
import { SaasSettings } from './SaasSettings';
import type { MtSettings } from '../api';
import type { SaasRole } from './SaasSidebar';

const SETTINGS: MtSettings = {
  idleDev: true, idleServing: false, defaultSchedule: 'Mon–Fri 08:00–20:00 UTC', defaultAccess: 'public',
  resourceCap: 50, retentionDays: 90, theme: 'light', scheduleTzDefault: 'Europe/London',
  onDemandConfirmThresholdUsd: 150, onDemandMonthlyCapUsd: null,
};

const settings = vi.mocked(api.mt.settings);
const settingsSet = vi.mocked(api.mt.settingsSet);

function renderAt(role: SaasRole = 'admin') {
  return render(
    <MantineProvider><Notifications /><SaasSettings role={role} /></MantineProvider>,
  );
}

describe('SaasSettings — view + org-admin edit (state-model wave)', () => {
  beforeEach(() => { settings.mockResolvedValue({ ...SETTINGS }); settingsSet.mockReset(); });
  afterEach(() => { cleanNotifications(); vi.clearAllMocks(); });

  it('loads + renders the values in read (view) mode', async () => {
    renderAt('admin');
    expect(await screen.findByText(/max 50 boxes/i)).toBeInTheDocument();
    expect(screen.getByText(/\$150\/mo/)).toBeInTheDocument(); // confirm guardrail value
    expect(screen.getByText(/^off$/)).toBeInTheDocument(); // monthly cap = off
  });

  it('RBAC: an org-admin sees Edit; a non-admin sees a read-only hint and NO Edit button', async () => {
    const { unmount } = renderAt('admin');
    expect(await screen.findByRole('button', { name: /edit/i })).toBeInTheDocument();
    unmount();
    renderAt('viewer');
    expect(await screen.findByText(/needs org-admin to edit/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^edit$/i })).not.toBeInTheDocument();
  });

  it('edit → toggle a policy → Save PUTs the draft, toasts, and returns to view with the new value', async () => {
    const u = userEvent.setup();
    settingsSet.mockImplementation(async (s) => s); // echo the merge
    renderAt('admin');
    await u.click(await screen.findByRole('button', { name: /edit/i }));
    // the numeric inputs render editable; assert the cap field is present (typing is exercised via the mock e2e)
    expect(await screen.findByRole('textbox', { name: /resource cap/i })).toBeInTheDocument();
    // toggle serving/k8s idle auto-sleep OFF→ON (a deterministic control) and save
    await u.click(await screen.findByRole('switch', { name: /idle auto-sleep — serving/i }));
    await u.click(screen.getByRole('button', { name: /save changes/i }));

    await waitFor(() => expect(settingsSet).toHaveBeenCalledTimes(1));
    expect(settingsSet.mock.calls[0][0]).toMatchObject({ idleServing: true });
    expect(await screen.findByText(/settings saved/i)).toBeInTheDocument(); // success toast
    expect(await screen.findByText(/serving\/k8s: on/i)).toBeInTheDocument(); // back in view with the saved value
  });

  it('a nullable guardrail toggles to OFF → Save sends null (guard disabled)', async () => {
    const u = userEvent.setup();
    settingsSet.mockImplementation(async (s) => s);
    renderAt('admin');
    await u.click(await screen.findByRole('button', { name: /edit/i }));
    // the confirm guardrail switch is currently ON ($150) — toggle it off
    await u.click(await screen.findByRole('switch', { name: /on-demand confirm over/i }));
    await u.click(screen.getByRole('button', { name: /save changes/i }));
    await waitFor(() => expect(settingsSet).toHaveBeenCalledTimes(1));
    expect(settingsSet.mock.calls[0][0].onDemandConfirmThresholdUsd).toBeNull();
  });

  it('a save FAILURE toasts the error and stays in edit mode (no false success)', async () => {
    const u = userEvent.setup();
    settingsSet.mockRejectedValue(new Error('server refused'));
    renderAt('admin');
    await u.click(await screen.findByRole('button', { name: /edit/i }));
    await u.click(screen.getByRole('button', { name: /save changes/i }));
    expect(await screen.findByText(/couldn.t save settings/i)).toBeInTheDocument();
    expect(screen.getByText(/server refused/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /save changes/i })).toBeInTheDocument(); // still editing
  });

  it('Cancel discards edits (no PUT, view unchanged)', async () => {
    const u = userEvent.setup();
    renderAt('admin');
    await u.click(await screen.findByRole('button', { name: /edit/i }));
    const cap = await screen.findByRole('textbox', { name: /resource cap/i });
    await u.clear(cap); await u.type(cap, '999');
    await u.click(screen.getByRole('button', { name: /cancel/i }));
    expect(settingsSet).not.toHaveBeenCalled();
    expect(await screen.findByText(/max 50 boxes/i)).toBeInTheDocument(); // original value
  });

  it('RBAC fail-closed: a role DROP to non-admin mid-edit abandons the draft (edit surface disappears)', async () => {
    const u = userEvent.setup();
    const { rerender } = render(<MantineProvider><Notifications /><SaasSettings role="admin" /></MantineProvider>);
    await u.click(await screen.findByRole('button', { name: /edit/i }));
    expect(await screen.findByRole('button', { name: /save changes/i })).toBeInTheDocument();
    rerender(<MantineProvider><Notifications /><SaasSettings role="viewer" /></MantineProvider>);
    await waitFor(() => expect(screen.queryByRole('button', { name: /save changes/i })).not.toBeInTheDocument());
    expect(screen.getByText(/needs org-admin to edit/i)).toBeInTheDocument();
  });

  it('nullable guardrail RESTORES its prior amount on off→on (an unsaved edit is not lost)', async () => {
    const u = userEvent.setup();
    settingsSet.mockImplementation(async (s) => s);
    renderAt('admin');
    await u.click(await screen.findByRole('button', { name: /edit/i }));
    const sw = await screen.findByRole('switch', { name: /on-demand confirm over/i });
    await u.click(sw); // off (→ null, NumberInput hidden)
    await u.click(sw); // on again → should restore $150, NOT $0
    await u.click(screen.getByRole('button', { name: /save changes/i }));
    await waitFor(() => expect(settingsSet).toHaveBeenCalledTimes(1));
    expect(settingsSet.mock.calls[0][0].onDemandConfirmThresholdUsd).toBe(150);
  });

  it('double-submit guard: two rapid Save clicks fire exactly ONE PUT', async () => {
    const u = userEvent.setup();
    let resolve!: (v: MtSettings) => void;
    settingsSet.mockImplementation(() => new Promise<MtSettings>((r) => { resolve = r; }));
    renderAt('admin');
    await u.click(await screen.findByRole('button', { name: /edit/i }));
    const saveBtn = screen.getByRole('button', { name: /save changes/i });
    await u.click(saveBtn);
    await u.click(saveBtn); // second click while the first PUT is in flight
    resolve({ ...SETTINGS });
    await waitFor(() => expect(settingsSet).toHaveBeenCalledTimes(1));
  });

  it('surfaces a load error honestly', async () => {
    settings.mockRejectedValue(new Error('boom'));
    renderAt('admin');
    expect(await screen.findByText(/couldn.t load settings/i)).toBeInTheDocument();
  });

  it('renders a tab bar: policies is the default, the SSH Keys tab shows the keys panel', async () => {
    const u = userEvent.setup();
    renderAt('admin');
    expect(await screen.findByRole('tab', { name: /defaults & policies/i })).toBeInTheDocument();
    expect(screen.queryByTestId('ssh-panel-stub')).not.toBeInTheDocument(); // not mounted until opened
    await u.click(screen.getByRole('tab', { name: /ssh keys/i }));
    expect(await screen.findByTestId('ssh-panel-stub')).toBeInTheDocument();
  });

  it('initialTab="ssh" (the Manage-keys deep link) opens directly on the SSH Keys tab', async () => {
    render(<MantineProvider><Notifications /><SaasSettings role="viewer" initialTab="ssh" /></MantineProvider>);
    expect(await screen.findByTestId('ssh-panel-stub')).toBeInTheDocument();
  });
});
