import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';

vi.mock('../api', () => ({
  api: { sshKeys: {
    list: vi.fn(), save: vi.fn(), remove: vi.fn(),
    verifyChallenge: vi.fn(), verify: vi.fn(), clearVerification: vi.fn(),
  } },
  ApiError: class ApiError extends Error {},
}));
import { api } from '../api';
import { SshKeysPanel } from './SshKeysPanel';
import type { SavedSshKeyV1, SshKeyListV1 } from '@idlezero/contracts';

const VALID_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAbCdEfGhIjKlMnOpQrStUvWxYz dev@laptop';

const key = (id: string, scope: 'user' | 'org', label: string, fp: string): SavedSshKeyV1 => ({
  v: 1, id, scope, label, publicKey: `ssh-ed25519 AAAAbase64${id} dev@x`, fingerprint: `SHA256:${fp}`,
  createdAt: '2026-07-01T10:00:00.000Z',
});

const LIST_MEMBER: SshKeyListV1 = {
  v: 1,
  personal: [key('k1', 'user', 'laptop', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')],
  org: [key('k2', 'org', 'ci-shared', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb')],
  canManageOrg: false,
};
const LIST_ADMIN: SshKeyListV1 = { ...LIST_MEMBER, canManageOrg: true };

const list = vi.mocked(api.sshKeys.list);
const save = vi.mocked(api.sshKeys.save);
const remove = vi.mocked(api.sshKeys.remove);

const renderPanel = () => render(<MantineProvider><SshKeysPanel /></MantineProvider>);

describe('SshKeysPanel — Settings › SSH Keys management (W1)', () => {
  beforeEach(() => { list.mockResolvedValue(LIST_MEMBER); save.mockReset(); remove.mockReset(); });
  afterEach(() => vi.clearAllMocks());

  it('renders both groups with label, fingerprint and added date', async () => {
    renderPanel();
    const mine = await screen.findByRole('region', { name: /my keys/i });
    expect(within(mine).getByText('laptop')).toBeInTheDocument();
    expect(within(mine).getByText(/SHA256:aaa/)).toBeInTheDocument();
    const org = screen.getByRole('region', { name: /organization keys/i });
    expect(within(org).getByText('ci-shared')).toBeInTheDocument();
    // an added date is shown for a row (locale-formatted from createdAt)
    expect(within(mine).getByText(/added/i)).toBeInTheDocument();
  });

  it('shows empty states when there are no keys', async () => {
    list.mockResolvedValue({ v: 1, personal: [], org: [], canManageOrg: false });
    renderPanel();
    expect(await screen.findByText(/no personal keys yet/i)).toBeInTheDocument();
    expect(screen.getByText(/no shared org keys yet/i)).toBeInTheDocument();
  });

  it('surfaces a load error honestly', async () => {
    list.mockRejectedValue(new Error('boom'));
    renderPanel();
    expect(await screen.findByText(/couldn.t load ssh keys/i)).toBeInTheDocument();
  });

  it('adds a personal key: valid label + key → POST scope=user, then refreshes', async () => {
    const u = userEvent.setup();
    save.mockResolvedValue(key('k9', 'user', 'work', 'ccc'));
    renderPanel();
    const mine = await screen.findByRole('region', { name: /my keys/i });
    await u.click(within(mine).getByRole('button', { name: /add key/i }));
    await u.type(within(mine).getByRole('textbox', { name: /label/i }), 'work');
    await u.type(within(mine).getByRole('textbox', { name: /public key/i }), VALID_KEY);
    await u.click(within(mine).getByRole('button', { name: /^save key$/i }));
    await waitFor(() => expect(save).toHaveBeenCalledWith({ scope: 'user', label: 'work', publicKey: VALID_KEY }));
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2)); // initial + refresh
  });

  it('names an invalid public key precisely and does NOT call save', async () => {
    const u = userEvent.setup();
    renderPanel();
    const mine = await screen.findByRole('region', { name: /my keys/i });
    await u.click(within(mine).getByRole('button', { name: /add key/i }));
    await u.type(within(mine).getByRole('textbox', { name: /label/i }), 'bad');
    await u.type(within(mine).getByRole('textbox', { name: /public key/i }), 'not-a-key');
    expect(within(mine).getByRole('button', { name: /^save key$/i })).toBeDisabled();
    expect(within(mine).getByText(/not a valid openssh public key/i)).toBeInTheDocument();
    expect(save).not.toHaveBeenCalled();
  });

  it('RBAC: a non-admin sees NO org add/delete affordance, but a "needs org-admin" hint', async () => {
    renderPanel();
    const org = await screen.findByRole('region', { name: /organization keys/i });
    expect(within(org).queryByRole('button', { name: /add key/i })).not.toBeInTheDocument();
    expect(within(org).queryByRole('button', { name: /remove/i })).not.toBeInTheDocument();
    expect(within(org).getByText(/needs an org-admin/i)).toBeInTheDocument();
  });

  it('RBAC: an org-admin adds a shared key with scope=org', async () => {
    const u = userEvent.setup();
    list.mockResolvedValue(LIST_ADMIN);
    save.mockResolvedValue(key('k8', 'org', 'deploy', 'ddd'));
    renderPanel();
    const org = await screen.findByRole('region', { name: /organization keys/i });
    await u.click(within(org).getByRole('button', { name: /add key/i }));
    await u.type(within(org).getByRole('textbox', { name: /label/i }), 'deploy');
    await u.type(within(org).getByRole('textbox', { name: /public key/i }), VALID_KEY);
    await u.click(within(org).getByRole('button', { name: /^save key$/i }));
    await waitFor(() => expect(save).toHaveBeenCalledWith({ scope: 'org', label: 'deploy', publicKey: VALID_KEY }));
  });

  it('delete asks for confirmation DISCLOSING that existing boxes keep the key, then DELETEs', async () => {
    const u = userEvent.setup();
    remove.mockResolvedValue({ ok: true });
    renderPanel();
    const mine = await screen.findByRole('region', { name: /my keys/i });
    await u.click(within(mine).getByRole('button', { name: /remove laptop/i }));
    // consequence disclosure BEFORE anything is deleted
    expect(screen.getByText(/not removed from existing boxes/i)).toBeInTheDocument();
    expect(remove).not.toHaveBeenCalled();
    await u.click(screen.getByRole('button', { name: /^remove key$/i }));
    await waitFor(() => expect(remove).toHaveBeenCalledWith('k1', 'user'));
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2)); // refresh after delete
  });

  it('delete confirmation can be cancelled — no DELETE fires', async () => {
    const u = userEvent.setup();
    renderPanel();
    const mine = await screen.findByRole('region', { name: /my keys/i });
    await u.click(within(mine).getByRole('button', { name: /remove laptop/i }));
    await u.click(screen.getByRole('button', { name: /cancel/i }));
    expect(remove).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByText(/not removed from existing boxes/i)).not.toBeInTheDocument());
  });

  it('W2: a verified key shows the possession badge with its date + verifier tooltip; Clear removes it', async () => {
    const u = userEvent.setup();
    const verified = {
      ...key('k1', 'user' as const, 'laptop', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'),
      verification: { verifiedAt: '2026-07-15T09:00:00.000Z', verifiedBy: { userId: 'u1', displayNameSnapshot: 'ali' } },
    };
    list.mockResolvedValue({ v: 1, personal: [verified], org: [], canManageOrg: false });
    vi.mocked(api.sshKeys.clearVerification).mockResolvedValue(verified);
    renderPanel();
    const badge = await screen.findByText(/possession verified/i);
    expect(badge).toBeInTheDocument();
    // the tooltip claims ONLY the evidence: who submitted it, when — never "can connect"
    expect(badge.closest('[title]')?.getAttribute('title')).toMatch(/submitted by ali/i);
    await u.click(screen.getByRole('button', { name: /clear verification of laptop/i }));
    await waitFor(() => expect(api.sshKeys.clearVerification).toHaveBeenCalledWith('k1', 'user'));
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2)); // refresh after clear
  });

  it('W2 verify flow: client-composed command from the USER-editable key path (default = the how-to file); paste → submit; a mismatch shows a friendly retryable error', async () => {
    const u = userEvent.setup();
    vi.mocked(api.sshKeys.verifyChallenge).mockResolvedValue({
      v: 1, challengeId: 'ch1', payloadToken: 'idlezero-possession-v1.abc',
      command: 'server-side-fallback', expiresAt: '2026-07-19T12:05:00.000Z',
    });
    vi.mocked(api.sshKeys.verify).mockRejectedValueOnce(new Error('signature-mismatch'));
    renderPanel();
    const mine = await screen.findByRole('region', { name: /my keys/i });
    await u.click(within(mine).getByRole('button', { name: /verify laptop/i }));
    // the command is composed CLIENT-SIDE from the token + the default path (matches the how-to's file name).
    // The leading ~/ sits OUTSIDE the quotes (a fully-quoted '~/...' does NOT tilde-expand — empirically verified).
    const pathInput = await screen.findByRole('textbox', { name: /private key path/i });
    expect(pathInput).toHaveValue('~/.ssh/id_ed25519_idlezero');
    expect(screen.getByText("printf %s 'idlezero-possession-v1.abc' | ssh-keygen -Y sign -f ~/'.ssh/id_ed25519_idlezero' -n idlezero/key-possession/v1 -")).toBeInTheDocument();
    // editing the path re-composes the command live (same tilde-outside-quotes form)
    await u.clear(pathInput);
    await u.type(pathInput, '~/.ssh/id_ed25519');
    expect(screen.getByText(/-f ~\/'\.ssh\/id_ed25519' -n/)).toBeInTheDocument();
    // an absolute path is fully single-quoted (a literal — nothing expands inside)
    await u.clear(pathInput);
    await u.type(pathInput, '/keys/dev key');
    expect(screen.getByText(/-f '\/keys\/dev key' -n/)).toBeInTheDocument();
    await u.clear(pathInput);
    await u.type(pathInput, '~/.ssh/id_ed25519');
    // a quote in the path is refused BEFORE composing a broken command
    await u.type(pathInput, "'");
    expect(screen.getByText(/cannot contain quote characters/i)).toBeInTheDocument();
    expect(screen.queryByText(/ssh-keygen -Y sign/)).not.toBeInTheDocument();
    await u.type(pathInput, '{backspace}');

    await u.type(screen.getByRole('textbox', { name: /paste the whole signature block/i }), 'BEGIN SSH SIGNATURE x');
    await u.click(screen.getByRole('button', { name: /submit signature/i }));
    // friendly mapped error, challenge NOT consumed → retry allowed
    expect(await screen.findByText(/not made by this key/i)).toBeInTheDocument();
    vi.mocked(api.sshKeys.verify).mockResolvedValueOnce(key('k1', 'user', 'laptop', 'aaa'));
    await u.click(screen.getByRole('button', { name: /submit signature/i }));
    await waitFor(() => expect(api.sshKeys.verify).toHaveBeenLastCalledWith('k1', 'user',
      { challengeId: 'ch1', signature: 'BEGIN SSH SIGNATURE x' }));
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2)); // refresh after success
  });

  it('W2 verify flow: the Windows variant is PowerShell-safe (Set-Content -NoNewline + file sign + Get-Content .sig)', async () => {
    const u = userEvent.setup();
    vi.mocked(api.sshKeys.verifyChallenge).mockResolvedValue({
      v: 1, challengeId: 'ch1', payloadToken: 'idlezero-possession-v1.abc',
      command: 'server-side-fallback', expiresAt: '2026-07-19T12:05:00.000Z',
    });
    renderPanel();
    const mine = await screen.findByRole('region', { name: /my keys/i });
    await u.click(within(mine).getByRole('button', { name: /verify laptop/i }));
    await screen.findByRole('textbox', { name: /private key path/i });
    await u.click(screen.getByRole('radio', { name: /windows/i }));
    // no printf/echo (echo would append a newline and corrupt the signed bytes) — three explicit steps
    expect(await screen.findByText(/Set-Content -NoNewline -Path "\$env:TEMP\\idlezero-challenge\.txt" -Value 'idlezero-possession-v1\.abc'/)).toBeInTheDocument();
    expect(screen.getByText(/ssh-keygen -Y sign -f "\$env:USERPROFILE\\\.ssh\\id_ed25519_idlezero" -n idlezero\/key-possession\/v1/)).toBeInTheDocument();
    expect(screen.getByText(/Get-Content "\$env:TEMP\\idlezero-challenge\.txt\.sig"/)).toBeInTheDocument();

    // a USER-EDITED Windows path becomes a PS-LITERAL single-quoted string — $() / backticks stay INERT
    // (PowerShell evaluates them inside DOUBLE quotes; codex finding, injection-by-copy prevented)
    const pathInput = screen.getByRole('textbox', { name: /private key path/i });
    await u.clear(pathInput);
    await u.type(pathInput, 'C:\\keys\\my key');
    expect(await screen.findByText(/-f 'C:\\keys\\my key' -n/)).toBeInTheDocument(); // PS-literal single quotes

    // an EDITED path containing $ or a backtick is REFUSED (PS-literals do not expand variables; and an
    // edited "$env:USERPROFILE\..." suffix in double quotes would evaluate $() — codex round-2 injection)
    await u.clear(pathInput);
    await u.type(pathInput, '$env:USERPROFILE\\.ssh\\$(evil)');
    expect(await screen.findByText(/PowerShell variables are not expanded here/i)).toBeInTheDocument();
    expect(screen.queryByText(/\$\(evil\)/)).not.toBeInTheDocument(); // no command composed with it
  });

  it('W2 verify flow: an embedded-key mismatch shows BOTH fingerprints (evidence, not a shrug)', async () => {
    const u = userEvent.setup();
    vi.mocked(api.sshKeys.verifyChallenge).mockResolvedValue({
      v: 1, challengeId: 'ch1', payloadToken: 'idlezero-possession-v1.abc',
      command: 'server-side-fallback', expiresAt: '2026-07-19T12:05:00.000Z',
    });
    vi.mocked(api.sshKeys.verify).mockRejectedValueOnce(new Error(
      'signature-mismatch: the signature embeds a different key (SHA256:AAAA) — this saved key is SHA256:BBBB. Check the -f path: it must point at the private key of THIS saved public key',
    ));
    renderPanel();
    const mine = await screen.findByRole('region', { name: /my keys/i });
    await u.click(within(mine).getByRole('button', { name: /verify laptop/i }));
    await screen.findByRole('textbox', { name: /private key path/i });
    await u.type(screen.getByRole('textbox', { name: /paste the whole signature block/i }), 'BEGIN SSH SIGNATURE x');
    await u.click(screen.getByRole('button', { name: /submit signature/i }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('SHA256:AAAA');
    expect(alert.textContent).toContain('SHA256:BBBB');
  });

  it('W2 RBAC: a non-admin sees NO verify affordance on org keys', async () => {
    renderPanel();
    const org = await screen.findByRole('region', { name: /organization keys/i });
    expect(within(org).queryByRole('button', { name: /verify/i })).not.toBeInTheDocument();
  });

  it('the add form offers an ACCESSIBLE collapsed "How do I create an SSH key?" guide with per-OS steps', async () => {
    const u = userEvent.setup();
    renderPanel();
    const mine = await screen.findByRole('region', { name: /my keys/i });
    await u.click(within(mine).getByRole('button', { name: /add key/i }));
    // collapsed by default (low density) — no command text yet; the toggle declares its state (W3C disclosure)
    const toggle = within(mine).getByRole('button', { name: /how do i create an ssh key/i });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText(/ssh-keygen -t ed25519/)).not.toBeInTheDocument();
    await u.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(toggle).toHaveAttribute('aria-controls');

    // macOS default: dedicated file name + BOTH-paths existence guard GROUPED after mkdir
    // (`a && { b || b2 || c; }` — a re-run or a lone .pub skips generation; never an overwrite)
    const NIX_GEN = 'mkdir -p ~/.ssh && { [ -e ~/.ssh/id_ed25519_idlezero ] || [ -e ~/.ssh/id_ed25519_idlezero.pub ] || ssh-keygen -t ed25519 -f ~/.ssh/id_ed25519_idlezero -C "you@example.com"; }';
    expect(await screen.findByText(NIX_GEN)).toBeInTheDocument();
    expect(screen.getByText('cat ~/.ssh/id_ed25519_idlezero.pub')).toBeInTheDocument();
    expect(screen.getAllByText(/nothing is ever overwritten/i).length).toBeGreaterThan(0);

    // Linux: the COMPLETE generation command too (not just the print step)
    await u.click(screen.getByRole('radio', { name: /linux/i }));
    expect(await screen.findByText(NIX_GEN)).toBeInTheDocument();
    expect(screen.getByText('cat ~/.ssh/id_ed25519_idlezero.pub')).toBeInTheDocument();

    // Windows: the COMPLETE guarded PowerShell generation (BOTH paths) + print commands + install branch + PuTTY wording
    await u.click(screen.getByRole('radio', { name: /windows/i }));
    expect(await screen.findByText('mkdir "$env:USERPROFILE\\.ssh" -Force | Out-Null; if (!(Test-Path "$env:USERPROFILE\\.ssh\\id_ed25519_idlezero") -and !(Test-Path "$env:USERPROFILE\\.ssh\\id_ed25519_idlezero.pub")) { ssh-keygen -t ed25519 -f "$env:USERPROFILE\\.ssh\\id_ed25519_idlezero" -C "you@example.com" }')).toBeInTheDocument();
    expect(screen.getByText('type "$env:USERPROFILE\\.ssh\\id_ed25519_idlezero.pub"')).toBeInTheDocument();
    expect(screen.getByText(/install the OpenSSH Client/i)).toBeInTheDocument();
    expect(screen.getByText(/public key for pasting into OpenSSH/i)).toBeInTheDocument();

    // the FULL safety prohibition, not a fragment
    expect(screen.getByText(/never paste it here/i)).toBeInTheDocument();

    // close/reopen: the SAME persistent toggle collapses (focus never lost) and restores
    await u.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText(/install the OpenSSH Client/i)).not.toBeInTheDocument();
    await u.click(toggle);
    expect(await screen.findByText(/install the OpenSSH Client/i)).toBeInTheDocument(); // OS choice retained
  });

  it('the how-to guide appears in the ORG add form too (org-admin)', async () => {
    const u = userEvent.setup();
    list.mockResolvedValue(LIST_ADMIN);
    renderPanel();
    const org = await screen.findByRole('region', { name: /organization keys/i });
    await u.click(within(org).getByRole('button', { name: /add key/i }));
    expect(within(org).getByRole('button', { name: /how do i create an ssh key/i })).toBeInTheDocument();
  });

  it('a save FAILURE surfaces the server message and keeps the form (no false success)', async () => {
    const u = userEvent.setup();
    save.mockRejectedValue(new Error('a key with this fingerprint exists'));
    renderPanel();
    const mine = await screen.findByRole('region', { name: /my keys/i });
    await u.click(within(mine).getByRole('button', { name: /add key/i }));
    await u.type(within(mine).getByRole('textbox', { name: /label/i }), 'work');
    await u.type(within(mine).getByRole('textbox', { name: /public key/i }), VALID_KEY);
    await u.click(within(mine).getByRole('button', { name: /^save key$/i }));
    expect(await screen.findByText(/fingerprint exists/i)).toBeInTheDocument();
    expect(within(mine).getByRole('textbox', { name: /label/i })).toBeInTheDocument(); // form kept for retry
  });
});
