import { beforeEach, describe, expect, it } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MOCK_UNSAVED_BOX_KEY, handle, resetMockState, setRole, setScenario, type Scenario } from '@idlezero/web-mock';
import type { BoxTemplateV1 } from '@idlezero/contracts';
import type { MtVm } from '../../api';
import { renderWithMock } from '../../test-utils';
import { DeleteBoxCard } from './DeleteBoxCard';

// The delete dialog on the REAL mock handlers (the code the running prototype uses): the wire shapes the dialog builds its
// request from — the disk read, the box's recorded key fingerprints, the template routes — are the mock's, not a stub's.

const box = (id: string) => (handle('GET', '/mt/vms', undefined).body as MtVm[]).find((v) => v.id === id)!;
const templates = () => handle('GET', '/mt/box-templates', undefined).body as BoxTemplateV1[];
const ops = () => handle('GET', '/mt/box-operations', undefined).body as Array<{ choices: { dataDisks: string | null } }>;

/** The mock world is reset FIRST, then the card is mounted on the seeded box (a previous test may have deleted it). */
function mountOn(id: string, scenario: Scenario = 'healthy') {
  resetMockState(); setRole('admin'); setScenario(scenario);
  return renderWithMock(<DeleteBoxCard vm={box(id)} onDeleted={() => undefined} />, 'admin', scenario);
}
async function openDialog() {
  const del = await screen.findByRole('button', { name: /delete box…/i });
  await waitFor(() => expect(del).toBeEnabled());
  await userEvent.click(del);
}

beforeEach(() => localStorage.clear());

describe('delete dialog on the mock — a pasted key (design §3.3a)', () => {
  it('vm5 was created with a key nobody saved: no saved key matches, the pasted key is checked against the box\'s fingerprint, saved, referenced by the template — and the box is then deleted with the receipt', async () => {
    mountOn('vm5');
    await openDialog();
    await userEvent.click(await screen.findByRole('checkbox', { name: /Save this box’s settings as a template/ }));
    expect(await screen.findByText(/None of your saved SSH keys matches this box’s keys/)).toBeInTheDocument();
    await userEvent.click(screen.getByLabelText('Box public key'));
    await userEvent.paste(MOCK_UNSAVED_BOX_KEY);
    await userEvent.click(screen.getByRole('button', { name: 'Check and save this key' }));
    expect(await screen.findByText(/SSH key saved as a reference: “ondemand-build-agent key”\./)).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText(/type .* to confirm/i), 'ondemand-build-agent');
    await userEvent.click(screen.getByRole('button', { name: 'Delete box' }));
    await waitFor(() => expect(templates().some((t) => t.source.boxId === 'vm5')).toBe(true));
    const t = templates().find((x) => x.source.boxId === 'vm5')!;
    expect(t.settings.sshKey).toMatchObject({ kind: 'known', value: { kind: 'saved', scope: 'personal' } });
    expect(await screen.findByText(/Template “ondemand-build-agent” was saved/)).toBeInTheDocument();
  });

  it('a key that is not vm5\'s is refused in the dialog and leaves NO saved key behind', async () => {
    mountOn('vm5');
    await openDialog();
    await userEvent.click(await screen.findByRole('checkbox', { name: /Save this box’s settings as a template/ }));
    await screen.findByText(/None of your saved SSH keys matches this box’s keys/);
    const before = (handle('GET', '/mt/ssh-keys', undefined).body as { personal: unknown[]; org: unknown[] });
    await userEvent.click(screen.getByLabelText('Box public key'));
    await userEvent.paste('ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl me@laptop');
    await userEvent.click(screen.getByRole('button', { name: 'Check and save this key' }));
    expect(await screen.findByText(/This is not that box’s key\./)).toBeInTheDocument();
    const after = (handle('GET', '/mt/ssh-keys', undefined).body as { personal: unknown[]; org: unknown[] });
    expect(after.personal).toHaveLength(before.personal.length);
    expect(after.org).toHaveLength(before.org.length);
  });
});

describe('delete dialog on the mock — the choice is bound to the disks shown (F1-01)', () => {
  it('vm1 (one app-created data disk with an instance id): the delete is accepted with the identity-bound list and the keep choice is journaled', async () => {
    mountOn('vm1');
    await openDialog();
    await userEvent.click(await screen.findByRole('radio', { name: /keep these data disks/i }));
    await userEvent.type(screen.getByLabelText(/type .* to confirm/i), 'spot-devbox-orion');
    await userEvent.click(screen.getByRole('button', { name: 'Delete box' }));
    await waitFor(() => expect(ops().length).toBeGreaterThan(0));
    expect(ops().some((o) => o.choices.dataDisks === 'keep')).toBe(true);
  });

  it('disk-identity-missing: the dialog says the disks cannot be named, shows what is kept, and the delete (empty list) is still accepted', async () => {
    mountOn('vm1', 'disk-identity-missing');
    await openDialog();
    const alert = await screen.findByText(/will stay, whatever you choose/);
    expect(alert).toBeInTheDocument();
    expect(screen.getByText(/Azure did not return the exact identity \(the instance id\) of spot-devbox-orion-data-0/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('radio', { name: /delete these data disks/i }));
    expect(screen.getByText(/Keeps 1 data disk\(s\) whose exact identity was not returned/)).toBeInTheDocument();
    expect(screen.getByText(/it stays and keeps billing/)).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText(/type .* to confirm/i), 'spot-devbox-orion');
    await userEvent.click(screen.getByRole('button', { name: 'Delete box' }));
    await waitFor(() => expect(ops().length).toBeGreaterThan(0));
  });
});
