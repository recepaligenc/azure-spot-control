import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import { SavedSshKeyPicker } from './SavedSshKeyPicker';
import { api } from '../api';

const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl a@laptop';

vi.mock('../api', async () => {
  const actual = await vi.importActual<typeof import('../api')>('../api');
  return { ...actual, api: { ...actual.api, sshKeys: { list: vi.fn(), save: vi.fn(), remove: vi.fn() } } };
});

function renderPicker(props: Partial<React.ComponentProps<typeof SavedSshKeyPicker>> = {}) {
  const onPick = vi.fn();
  render(
    <MantineProvider theme={{ respectReducedMotion: true }}>
      <SavedSshKeyPicker currentKey={props.currentKey ?? ''} onPick={props.onPick ?? onPick} />
    </MantineProvider>,
  );
  return { onPick };
}

describe('SavedSshKeyPicker', () => {
  beforeEach(() => vi.clearAllMocks());

  it('hides itself (renders nothing usable) when the list cannot load — plain textarea still works', async () => {
    vi.mocked(api.sshKeys.list).mockRejectedValue(new Error('no gateway'));
    renderPicker();
    await waitFor(() => expect(api.sshKeys.list).toHaveBeenCalled());
    expect(screen.queryByLabelText(/use a saved ssh key/i)).not.toBeInTheDocument();
  });

  it('lists saved keys and picking one fills the key (onPick)', async () => {
    vi.mocked(api.sshKeys.list).mockResolvedValue({
      v: 1, canManageOrg: true,
      personal: [{ v: 1, id: 'k1', scope: 'user', label: 'laptop', publicKey: KEY, fingerprint: 'SHA256:abcdefghij', createdAt: '2026-07-10T00:00:00Z' }],
      org: [],
    });
    const { onPick } = renderPicker();
    const select = await screen.findByLabelText(/use a saved ssh key/i);
    await userEvent.click(select);
    await userEvent.click(await screen.findByText(/laptop · SHA256:abcdefghij/i));
    expect(onPick).toHaveBeenCalledWith(KEY);
  });

  it('offers "Save this key" for a valid, unsaved key and calls save with the chosen scope', async () => {
    vi.mocked(api.sshKeys.list).mockResolvedValue({ v: 1, canManageOrg: true, personal: [], org: [] });
    vi.mocked(api.sshKeys.save).mockResolvedValue({ v: 1, id: 'k9', scope: 'user', label: 'laptop', publicKey: KEY, fingerprint: 'SHA256:x', createdAt: 'now' });
    renderPicker({ currentKey: KEY });
    const labelInput = await screen.findByLabelText(/label for the saved key/i);
    await userEvent.type(labelInput, 'laptop');
    await userEvent.click(screen.getByRole('button', { name: /^save$/i }));
    await waitFor(() => expect(api.sshKeys.save).toHaveBeenCalledWith({ scope: 'user', label: 'laptop', publicKey: KEY }));
  });

  it('a non-admin cannot pick the Org destination (disabled) — org keys need an org-admin', async () => {
    vi.mocked(api.sshKeys.list).mockResolvedValue({ v: 1, canManageOrg: false, personal: [], org: [] });
    renderPicker({ currentKey: KEY });
    expect(await screen.findByText(/org \(shared\) keys need an org-admin/i)).toBeInTheDocument();
  });

  it('renders a "Manage keys" affordance when wired, and it fires the navigation callback', async () => {
    vi.mocked(api.sshKeys.list).mockResolvedValue({ v: 1, canManageOrg: false, personal: [], org: [] });
    const onManageKeys = vi.fn();
    render(
      <MantineProvider theme={{ respectReducedMotion: true }}>
        <SavedSshKeyPicker currentKey="" onPick={vi.fn()} onManageKeys={onManageKeys} />
      </MantineProvider>,
    );
    const link = await screen.findByRole('button', { name: /manage keys/i });
    await userEvent.click(link);
    expect(onManageKeys).toHaveBeenCalledTimes(1);
  });

  it('a paste CONTAINING a saved key + invalid trailing content reports NO match (stays editable, error visible)', async () => {
    const onMatchedSaved = vi.fn();
    vi.mocked(api.sshKeys.list).mockResolvedValue({
      v: 1, canManageOrg: false, org: [],
      personal: [{ v: 1, id: 'k1', scope: 'user', label: 'laptop', publicKey: KEY, fingerprint: 'SHA256:abc', createdAt: '2026-07-10T00:00:00Z' }],
    });
    render(
      <MantineProvider theme={{ respectReducedMotion: true }}>
        <SavedSshKeyPicker currentKey={KEY + '\ngarbage-second-line'} onPick={vi.fn()} onMatchedSaved={onMatchedSaved} />
      </MantineProvider>,
    );
    await waitFor(() => expect(api.sshKeys.list).toHaveBeenCalled());
    // the WHOLE value is invalid → never reported as a saved-key match (codex round-2: no false summary)
    await waitFor(() => expect(onMatchedSaved).toHaveBeenCalledWith(null));
    expect(onMatchedSaved).not.toHaveBeenCalledWith(expect.objectContaining({ id: 'k1' }));
  });

  it('does NOT offer save for an invalid key', async () => {
    vi.mocked(api.sshKeys.list).mockResolvedValue({ v: 1, canManageOrg: true, personal: [], org: [] });
    renderPicker({ currentKey: 'not-a-key' });
    await waitFor(() => expect(api.sshKeys.list).toHaveBeenCalled());
    expect(screen.queryByLabelText(/label for the saved key/i)).not.toBeInTheDocument();
  });
});
