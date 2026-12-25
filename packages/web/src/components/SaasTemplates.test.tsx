import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { handle, setRole } from '@idlezero/web-mock';
import type { BoxTemplateV1 } from '@idlezero/contracts';
import { renderWithMock } from '../test-utils';
import { SaasTemplates } from './SaasTemplates';
import type { SaasRole } from './SaasSidebar';

// The Templates screen on the REAL mock handlers (the same code the running prototype uses): frame A of the GATE B1
// sketch — a card per template with its source, what it creates, the estimate (price roles), the OS note and the actions.

afterEach(() => { localStorage.clear(); vi.restoreAllMocks(); });
beforeEach(() => localStorage.clear());

const card = async (name: string) => within(await screen.findByRole('region', { name: `Template ${name}` }));
const list = () => handle('GET', '/mt/box-templates', undefined).body as BoxTemplateV1[];
function show(role: SaasRole = 'admin', scenario: Parameters<typeof renderWithMock>[2] = 'healthy', props: Partial<Parameters<typeof SaasTemplates>[0]> = {}) {
  return renderWithMock(<SaasTemplates role={role} onStartAgain={() => {}} {...props} />, role === 'admin' ? 'admin' : role, scenario);
}

describe('the list (frame A)', () => {
  it('shows a card per template: name, source box, saved by, what it creates, the OS note and the four actions', async () => {
    show();
    const c = await card('old-ci-box');
    expect(c.getByText(/From box spot-old-ci · saved by Ayse K\./)).toBeInTheDocument();
    expect(c.getByText('Spot · Standard_D2as_v5 · eastus · 128 GiB OS disk + 128 GiB data disk')).toBeInTheDocument();
    expect(c.getByText(/Latest Ubuntu 22\.04 image at create time — a fresh machine; installed software and files are not included\./)).toBeInTheDocument();
    for (const n of ['Start again', 'Details of old-ci-box', 'Rename old-ci-box', 'Delete template old-ci-box']) expect(c.getByRole('button', { name: n })).toBeEnabled();
    expect(screen.getAllByRole('region', { name: /^Template / }).map((r) => r.getAttribute('aria-label'))).toEqual(['Template old-ci-box', 'Template build-box', 'Template legacy-dev']);
  });
  it('an admin sees a monthly estimate; an unknown setting makes it "—", never $0', async () => {
    show();
    expect(await (await card('build-box')).findByText(/about \D*\d+ \/ month if it runs all month/)).toBeInTheDocument();
    const legacy = await card('legacy-dev'); // its public IP and data disk are not known
    await waitFor(() => expect(legacy.getByLabelText('Estimate for legacy-dev')).toHaveTextContent('—'));
    expect(legacy.getByText('on-demand')).toBeInTheDocument(); // the badge — a real on-demand source
    expect(legacy.getByText(/data disk not known/)).toBeInTheDocument();
  });
  it('a kept disk that can still be re-attached is NOT priced as a new disk (it already bills) and the estimate says so', async () => {
    show();
    expect(await (await card('old-ci-box')).findByText(/plus its kept data disk \(already billing\)/)).toBeInTheDocument();
  });
  it('the empty state points at the only way to make a template, and offers Boxes', async () => {
    const onOpenBoxes = vi.fn();
    show('admin', 'templates-empty', { onOpenBoxes });
    expect(await screen.findByText('No templates yet — save one from a box’s delete dialog.')).toBeInTheDocument();
    expect(screen.getByText(/Boxes deleted before this feature cannot become templates/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Open Boxes' }));
    expect(onOpenBoxes).toHaveBeenCalledTimes(1);
  });
  it('Start again hands the template id to the shell', async () => {
    const onStartAgain = vi.fn();
    show('admin', 'healthy', { onStartAgain });
    await userEvent.click(within(await screen.findByRole('region', { name: 'Template build-box' })).getByRole('button', { name: 'Start again' }));
    expect(onStartAgain).toHaveBeenCalledWith('tpl_build-box');
  });
});

describe('roles — members read; prices follow the cost audience; the server re-checks everything', () => {
  it('an operator (member) sees the cards and Details only: no Start again / Rename / Delete, and "estimate shown to admins"', async () => {
    show('operator');
    const c = await card('build-box');
    expect(c.getByLabelText('Estimate for build-box')).toHaveTextContent('estimate shown to admins');
    expect(c.getByRole('button', { name: 'Details of build-box' })).toBeInTheDocument();
    for (const n of [/start again/i, /^rename/i, /delete template/i]) expect(c.queryByRole('button', { name: n })).toBeNull();
    expect(c.getByText(/need the Admin role/)).toBeInTheDocument();
  });
  it('finops and auditor (the Cost & FinOps audience) see the estimate but no buttons', async () => {
    show('finops');
    const c = await card('build-box');
    expect(await c.findByText(/about \D*\d+ \/ month/)).toBeInTheDocument();
    expect(c.queryByRole('button', { name: /start again/i })).toBeNull();
  });
  it('an operator never triggers a cost estimate', async () => {
    show('operator');
    await card('build-box');
    const calls = (global.fetch as unknown as { mock: { calls: Array<[string]> } }).mock.calls.map((x) => String(x[0]));
    expect(calls.some((u) => u.includes('/cost/estimate'))).toBe(false);
  });
});

describe('Details — the saved version with every setting Known or Not known', () => {
  it('shows the version id, who and when, the source and each setting; an unknown one reads "Not known — <reason>"', async () => {
    show();
    await userEvent.click((await card('legacy-dev')).getByRole('button', { name: 'Details of legacy-dev' }));
    const drawer = await screen.findByRole('dialog', { name: /Details — legacy-dev/ });
    expect(within(drawer).getByText('tv_legacy-dev-1')).toBeInTheDocument();
    expect(within(drawer).getByText(/Deniz O\./)).toBeInTheDocument();
    expect(within(drawer).getByText('legacy-dev-01')).toBeInTheDocument();
    expect(within(drawer).getByText('Not known — the box network could not be read when this was saved')).toBeInTheDocument();
    expect(within(drawer).getByText(/Not known — the saved key belongs to another person and is not visible to you/)).toBeInTheDocument();
    expect(within(drawer).getByText('On-demand')).toBeInTheDocument();
  });
  it('a used-up reference is explained next to the settings', async () => {
    show('admin', 'template-reference-consumed');
    await userEvent.click((await card('old-ci-box')).getByRole('button', { name: 'Details of old-ci-box' }));
    const drawer = await screen.findByRole('dialog', { name: /Details — old-ci-box/ });
    expect(within(drawer).getByText(/already re-attached to another box\. A new empty disk of the same size is created instead\./)).toBeInTheDocument();
  });
});

describe('Rename — an inline, CHARSET-filtered field (UI-CONSISTENCY §5a box-template-name)', () => {
  it('filters impossible characters as typed, names the allowed set, and refuses a taken or empty name', async () => {
    show();
    await userEvent.click((await card('build-box')).getByRole('button', { name: 'Rename build-box' }));
    const field = screen.getByLabelText('Template name');
    expect(screen.getByText(/Allowed: lowercase letters, digits and hyphen, 1–64 characters\./)).toBeInTheDocument();
    await userEvent.clear(field);
    expect(screen.getByText('Enter a name.')).toBeInTheDocument();
    await userEvent.type(field, 'Bad Name_!');
    expect(field).toHaveValue('badname'); // uppercase folded, space / underscore / ! dropped
    await userEvent.clear(field);
    await userEvent.type(field, 'old-ci-box');
    expect(screen.getByText('A template with this name already exists.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });
  it('a valid new name is saved: the card shows it, the version stays, nothing else changes', async () => {
    show();
    const versionBefore = list().find((t) => t.id === 'tpl_build-box')!.versionId;
    await userEvent.click((await card('build-box')).getByRole('button', { name: 'Rename build-box' }));
    const field = screen.getByLabelText('Template name');
    await userEvent.clear(field);
    await userEvent.type(field, 'ci-box');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('region', { name: 'Template ci-box' })).toBeInTheDocument();
    expect(list().find((t) => t.id === 'tpl_build-box')).toMatchObject({ name: 'ci-box', versionId: versionBefore });
  });
  it('Cancel leaves the name as it was', async () => {
    show();
    await userEvent.click((await card('build-box')).getByRole('button', { name: 'Rename build-box' }));
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('region', { name: 'Template build-box' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Template name')).toBeNull();
  });
});

describe('Delete template — the destructive pattern: re-type the exact name; nothing in Azure changes', () => {
  it('the confirm stays disabled until the exact name is typed, says what it does NOT touch, then removes only the template', async () => {
    show();
    const boxesBefore = (handle('GET', '/mt/vms', undefined).body as unknown[]).length;
    await userEvent.click((await card('build-box')).getByRole('button', { name: 'Delete template build-box' }));
    const dialog = await screen.findByRole('dialog', { name: 'Delete template' });
    expect(within(dialog).getByText('Deletes only the template. Nothing in Azure changes.')).toBeInTheDocument();
    const confirm = within(dialog).getByRole('button', { name: 'Delete template' });
    expect(confirm).toBeDisabled();
    await userEvent.type(within(dialog).getByLabelText(/type .* to confirm/i), 'build-bo');
    expect(confirm).toBeDisabled();
    await userEvent.type(within(dialog).getByLabelText(/type .* to confirm/i), 'x');
    expect(confirm).toBeEnabled();
    await userEvent.click(confirm);
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Template build-box' })).toBeNull());
    expect(list().map((t) => t.name)).toEqual(['old-ci-box', 'legacy-dev']);
    expect((handle('GET', '/mt/vms', undefined).body as unknown[]).length).toBe(boxesBefore);
  });
});

describe('narrow (390 px): the secondary actions fold into one overflow button', () => {
  it('shows Start again · Details · ⋯ and puts Rename and Delete template in the menu', async () => {
    const mm = window.matchMedia;
    window.matchMedia = ((q: string) => ({ ...mm(q), matches: /max-width/.test(q) })) as typeof window.matchMedia;
    try {
      show();
      const c = await card('build-box');
      await waitFor(() => expect(c.queryByRole('button', { name: 'Rename build-box' })).toBeNull());
      expect(c.getByRole('button', { name: 'Start again' })).toBeInTheDocument();
      expect(c.getByRole('button', { name: 'Details of build-box' })).toBeInTheDocument();
      await userEvent.click(c.getByRole('button', { name: 'More actions for build-box' }));
      expect(await screen.findByRole('menuitem', { name: 'Rename' })).toBeInTheDocument();
      expect(screen.getByRole('menuitem', { name: 'Delete template' })).toBeInTheDocument();
    } finally { window.matchMedia = mm; }
  });
});

describe('unresolved create attempts (templates-two) — listed with their exact parts; Dismiss hides in THIS browser only', () => {
  it('lists both with their parts, and Dismiss hides one and stays hidden after a re-render', async () => {
    const { unmount } = show('admin', 'templates-two');
    expect(await screen.findByText('Create of build-retry left parts in Azure')).toBeInTheDocument();
    expect(screen.getByText(/build-retry-data-0/)).toBeInTheDocument();
    expect(screen.getByText(/build-retry-ip/)).toBeInTheDocument();
    expect(screen.getByText('web-retry was created, but not everything you asked for is confirmed')).toBeInTheDocument();
    expect(screen.getAllByRole('region', { name: /^Template / })).toHaveLength(2); // exactly the pair of the sketch
    const alert = screen.getByText('Create of build-retry left parts in Azure').closest('[role="alert"]') as HTMLElement;
    await userEvent.click(within(alert).getByRole('button', { name: 'Dismiss this message' }));
    expect(screen.queryByText('Create of build-retry left parts in Azure')).toBeNull();
    unmount();
    show('admin', 'templates-two');
    expect(await screen.findByText('web-retry was created, but not everything you asked for is confirmed')).toBeInTheDocument();
    expect(screen.queryByText('Create of build-retry left parts in Azure')).toBeNull();
    expect(screen.getByText(/Dismiss only hides this line in this browser/)).toBeInTheDocument();
  });
});

describe('a given-up create attempt (create-attempt-reaped-unresolved) — "Mark as checked in Azure…", the audited operator action (T8)', () => {
  const REQ = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const CONSEQUENCE = 'The app stops listing this attempt and frees its own bookkeeping. Nothing in Azure changes: any resource you saw there — a VM, a disk, a public IP — stays yours to delete, and a disk or public IP keeps billing until you do.';
  const status = () => handle('GET', `/mt/vms/attempts/${REQ}`, undefined).body as { leftovers: unknown[]; resolvedBy?: string };
  const auditRows = () => (handle('GET', '/mt/activity', undefined).body as unknown as Array<{ action: string }>).filter((a) => a.action === 'create-attempt-checked-by-operator');

  it('an org-admin sees the line with every part it might have created, and the button; the dialog states the consequence and Cancel changes nothing', async () => {
    show('admin', 'create-attempt-reaped-unresolved');
    expect(await screen.findByText('Create of build-lost left parts in Azure')).toBeInTheDocument();
    expect(screen.getByText(/build-lost-data-0/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Mark the create of build-lost as checked in Azure' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent(CONSEQUENCE);
    expect(within(dialog).queryByRole('textbox')).toBeNull(); // a light confirm: nothing is destroyed, so no typed name
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(status().leftovers).toHaveLength(3);
    expect(auditRows()).toHaveLength(0);
  });

  it('Mark as checked: ONE audit row, the line leaves the list, the owner is told in a persistent status line, and a second press (by API) is idempotent', async () => {
    show('admin', 'create-attempt-reaped-unresolved');
    await userEvent.click(await screen.findByRole('button', { name: 'Mark the create of build-lost as checked in Azure' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Mark as checked' }));
    expect(await screen.findByText(/You marked the attempt of build-lost as checked in Azure\. Nothing in Azure changed/)).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText('Create of build-lost left parts in Azure')).toBeNull());
    expect(auditRows()).toHaveLength(1);
    expect(status()).toMatchObject({ leftovers: [], resolvedBy: 'operator-checked' });
    expect(handle('POST', `/mt/vms/attempts/${REQ}/checked`, {})).toMatchObject({ status: 200, body: { resolved: true, already: true } });
    expect(auditRows()).toHaveLength(1);
  });

  it('a refusal is shown in the dialog in the server\'s words, and the list is re-read (the offer was stale)', async () => {
    show('admin', 'create-attempt-reaped-unresolved');
    await userEvent.click(await screen.findByRole('button', { name: 'Mark the create of build-lost as checked in Azure' }));
    const spy = vi.spyOn((await import('../api')).api.mt.vms.attempts, 'markChecked').mockRejectedValue(new Error('this attempt is not waiting for a check (it is deleted)'));
    await userEvent.click(await screen.findByRole('button', { name: 'Mark as checked' }));
    expect(await screen.findByText('this attempt is not waiting for a check (it is deleted)')).toBeInTheDocument();
    expect(spy).toHaveBeenCalledWith(REQ);
    expect(screen.getByRole('dialog')).toBeInTheDocument(); // stays open with the reason
  });

  it('a non-admin sees the line but NO button (the route is org-admin only), and the server refuses them (403) with nothing written', async () => {
    show('operator', 'create-attempt-reaped-unresolved');
    expect(await screen.findByText('Create of build-lost left parts in Azure')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /as checked in Azure/ })).toBeNull();
    expect(handle('POST', `/mt/vms/attempts/${REQ}/checked`, {})).toMatchObject({ status: 403 });
    setRole('admin'); // the reads below are admin-only
    expect(auditRows()).toHaveLength(0);
    expect(status().leftovers).toHaveLength(3);
  });
});
