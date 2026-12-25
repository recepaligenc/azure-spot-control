import { StrictMode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import { Notifications, cleanNotifications } from '@mantine/notifications';

vi.mock('../api', () => ({
  api: {
    mt: {
      vms: {
        get: vi.fn(), start: vi.fn(), stop: vi.fn(), remove: vi.fn(), readopt: vi.fn(),
        idleStatus: vi.fn(), setIdlePolicy: vi.fn(), setWorkload: vi.fn(), keepAwake: vi.fn(),
        access: vi.fn(), setAccessMode: vi.fn(),
        schedule: vi.fn(), setSchedule: vi.fn(),
        network: vi.fn(),
        audit: vi.fn(), plan: vi.fn(),
        disks: vi.fn(), snapshots: vi.fn(),
        resize: vi.fn(), setMaxPrice: vi.fn(), reimage: vi.fn(), release: vi.fn(), runCommand: vi.fn(), attachDisk: vi.fn(),
      },
      cost: { vmSizes: vi.fn(), sizePrice: vi.fn(), vm: vi.fn() },
      evictionHistory: vi.fn(), stopSummary: vi.fn(),
      // UI-F-009: the box's address comes from the domain mappings; no domain by default (a test seeds its own)
      domains: vi.fn(async () => []),
      // LIFE-1 W6: the Danger zone first looks for an unfinished delete of this box (none here)
      boxOperations: { list: async () => [], get: vi.fn() },
    },
  },
}));
import { api } from '../api';
import { SaasBoxDetail, daysLabel, whyLine, windowChange } from './SaasBoxDetail';
import { boxStatus } from './SaasBoxes';
import type { MtVm, VmIdleStatus, AccessViewV1, MtVmSchedule, WorkloadType, VmNetwork } from '../api';
import type { VmCostEstimate } from '@idlezero/contracts';

type Mt = {
  get: ReturnType<typeof vi.fn>; start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn>; remove: ReturnType<typeof vi.fn>;
  idleStatus: ReturnType<typeof vi.fn>; setIdlePolicy: ReturnType<typeof vi.fn>; setWorkload: ReturnType<typeof vi.fn>; keepAwake: ReturnType<typeof vi.fn>;
  access: ReturnType<typeof vi.fn>; setAccessMode: ReturnType<typeof vi.fn>;
  schedule: ReturnType<typeof vi.fn>; setSchedule: ReturnType<typeof vi.fn>;
  network: ReturnType<typeof vi.fn>;
};
const mt = api.mt.vms as unknown as Mt;

function vm(over: Partial<MtVm> = {}): MtVm {
  return { id: 'v1', azureId: '/x/v1', accountId: 'ac1', name: 'web-eu', region: 'eastus', size: 'F8', priority: 'spot', powerState: 'running', desiredState: 'running', project: null, ...over };
}
function idle(over: Partial<VmIdleStatus> = {}): VmIdleStatus {
  return {
    vmId: 'v1', workload: 'interactive',
    policy: { source: 'org-default', enabled: true, idleThresholdMin: 30, graceMin: 5, bootGraceMin: 10, signalFreshnessSec: 180, idleOverridesSticky: false, enabledWorkloads: ['interactive'], allowCoarse: true },
    phase: 'active', lastActiveAt: new Date(Date.now() - 2 * 60_000).toISOString(), idleForMin: 2, signalSource: 'agent',
    stopAt: null, suppressedUntil: null, skipReason: 'within-threshold', idleStateVersion: 1,
    costDisclosure: 'compute stops; disk + public IP still bill',
    ...over,
  };
}
function access(over: Partial<AccessViewV1> = {}): AccessViewV1 {
  return {
    boxAzureId: 'v1', accessMode: 'public', appPorts: [443], mgmtAccess: 'ssh-key',
    drift: { status: 'conformant', observedAt: new Date().toISOString(), intendedVersion: 1 },
    cost: { line: 'Public — a Standard static public IP keeps billing (~$3.6/mo) even while the box is asleep.', hasStaticIpCost: true },
    capabilities: { cloud: 'azure', supportsAsgSource: true, supportsPrivateMode: true, privateInfraKind: 'bastion', perBoxIsolationKind: 'nic-nsg' },
    ruleDetailAvailable: true,
    ...over,
  };
}
function schedule(over: Partial<MtVmSchedule> = {}): MtVmSchedule {
  return { enabled: true, openUk: '08:00', closeUk: '20:00', days: [1, 2, 3, 4, 5], tz: 'UTC', ...over };
}
function net(over: Partial<VmNetwork> = {}): VmNetwork {
  return { publicIp: '20.1.2.3', publicFqdn: 'web-eu.eastus.cloudapp.azure.com', privateIp: '10.0.0.4', sshEndpoint: 'ssh azureuser@web-eu.eastus.cloudapp.azure.com', bastion: false, nsgInbound: [], posture: 'exposed', ...over };
}

function costRow(over: Partial<VmCostEstimate> = {}): VmCostEstimate {
  return { vmId: 'v1', name: 'web-eu', runningHours: 40, ratePerHour: 0.05, computeEstimate: 2, diskEstimate: 1.1, ipEstimate: 0.2, liveEstimate: 3.3, currency: 'USD', basis: 'compute+disk+ip', storageSynced: true, storageIncomplete: false, ...over };
}
function seedHappy(opts: { vm?: Partial<MtVm>; idle?: Partial<VmIdleStatus>; access?: Partial<AccessViewV1>; schedule?: Partial<MtVmSchedule>; network?: Partial<VmNetwork>; audit?: unknown[]; plan?: unknown; cost?: VmCostEstimate } = {}) {
  mt.get.mockResolvedValue(vm(opts.vm));
  mt.idleStatus.mockResolvedValue(idle(opts.idle));
  mt.access.mockResolvedValue(access(opts.access));
  mt.schedule.mockResolvedValue(schedule(opts.schedule));
  mt.network.mockResolvedValue(net(opts.network));
  evictionHistory.mockResolvedValue({ events: [], bySku: [] });
  vi.mocked(api.mt.stopSummary).mockResolvedValue({ provenance: 'legacy' });
  const more = api.mt.vms as unknown as Record<string, ReturnType<typeof vi.fn>>;
  more.disks.mockResolvedValue([{ id: 'd-os', name: 'web-eu-os', role: 'os', sizeGiB: 128, sku: 'Premium_LRS', lun: null, monthlyCost: 17.28, currency: 'USD', encryption: 'platform' }]);
  more.snapshots.mockResolvedValue([]);
  more.audit.mockResolvedValue(opts.audit ?? []);
  (api.mt.cost as unknown as { vm: ReturnType<typeof vi.fn> }).vm.mockResolvedValue(opts.cost ?? costRow());
  more.plan.mockResolvedValue(opts.plan ?? { desired: 'running', actual: 'running', action: 'none', willAct: false, reason: 'steady — schedule', asOf: new Date(Date.now() - 60_000).toISOString() });
}
const evictionHistory = (api.mt as unknown as { evictionHistory: ReturnType<typeof vi.fn> }).evictionHistory;

/** UI-P1-003-W4: the detail is seven tabs (Mock 2); a test opens the tab its card lives on. */
const openTab = async (name: string) => userEvent.click(await screen.findByRole('tab', { name }));
const render1 = (ui: React.ReactElement) =>
  render(<MantineProvider><Notifications />{ui}</MantineProvider>);
// Mantine's notifications store is module-global (survives unmount) — clean it between tests so a toast from one
// test can't leak into the next (the established pattern in SaasAccounts.test.tsx).
afterEach(() => { vi.clearAllMocks(); cleanNotifications(); });

// ── daysLabel: days are ISO weekdays 1..7 (1=Mon..7=Sun), the canonical backend encoding (vm-tags.ts). ──
describe('daysLabel (ISO 1..7)', () => {
  it('renders Mon–Fri for [1,2,3,4,5]', () => {
    expect(daysLabel([1, 2, 3, 4, 5])).toBe('Mon–Fri');
  });
  it('renders Every day for the full ISO week [1..7]', () => {
    expect(daysLabel([1, 2, 3, 4, 5, 6, 7])).toBe('Every day');
  });
  it('renders Sun for the ISO Sunday [7] (the 0..6 bug rendered undefined)', () => {
    expect(daysLabel([7])).toBe('Sun');
  });
  it('renders Sat & Sun for the ISO weekend [6,7]', () => {
    expect(daysLabel([6, 7])).toBe('Sat, Sun');
  });
});

describe('SaasBoxDetail — the box address comes from the domain mappings (UI-F-009)', () => {
  const domains = (boxes: unknown[]) => vi.mocked(api.mt.domains).mockResolvedValue([
    { id: 'd1', domain: 'acme.dev', ownership: 'verified', tls: 'active', binding: 'ac1', boxes } as never,
  ]);

  it('a mapped box shows its real host and that it is active', async () => {
    seedHappy();
    domains([{ host: 'dev.acme.dev', boxAzureId: '/x/v1', state: 'active' }, { host: 'other.acme.dev', boxAzureId: '/x/v2', state: 'active' }]);
    render1(<SaasBoxDetail vmId="v1" role="viewer" onBack={vi.fn()} />);
    const facts = await screen.findByRole('region', { name: 'Key facts' });
    expect(await within(facts).findByText('dev.acme.dev')).toBeTruthy();
    expect(within(facts).getByText('Active')).toBeTruthy();
    expect(within(facts).getByText('opening it wakes the box (~60s)')).toBeTruthy();
    expect(within(facts).queryByText('other.acme.dev')).toBeNull(); // another box's host is never shown here
    expect(screen.queryByText(/web-eu\.acme\.dev/)).toBeNull(); // never a host made up from the box name
  });

  it('an unmapped box says "No address yet" and links to Domains', async () => {
    seedHappy();
    domains([]);
    const onOpenDomains = vi.fn();
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} onOpenDomains={onOpenDomains} />);
    const facts = await screen.findByRole('region', { name: 'Key facts' });
    expect(await within(facts).findByText('No address yet — a machine gets one at create when its account has a verified domain')).toBeTruthy();
    await userEvent.click(within(facts).getByRole('button', { name: 'Open Domains' }));
    expect(onOpenDomains).toHaveBeenCalledTimes(1);
  });
});

describe('SaasBoxDetail', () => {
  it('loads a box and a running box offers Stop (admin); Back calls onBack', async () => {
    seedHappy();
    mt.stop.mockResolvedValue(vm({ powerState: 'deallocating' }));
    const onBack = vi.fn();
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={onBack} />);
    expect(await screen.findByText('web-eu')).toBeTruthy();
    const stopBtns = await screen.findAllByRole('button', { name: /^stop$/i });
    await userEvent.click(stopBtns[0]);
    await waitFor(() => expect(mt.stop).toHaveBeenCalledWith('v1'));
    await userEvent.click(screen.getByRole('button', { name: /boxes/i }));
    expect(onBack).toHaveBeenCalled();
  });

  it('an asleep box is cost-honest (disk + IP) and admin deletes via a type-the-name confirm; the result shows in place', async () => {
    seedHappy({ vm: { powerState: 'deallocated' } });
    // a real box answers with the journaled operation (LIFE-1); this one had no data disks, so no choice was asked
    mt.remove.mockResolvedValue({
      id: 'op_1', kind: 'delete', boxId: 'v1', boxName: 'web-eu', state: 'completed', choices: { dataDisks: null },
      // "Deleted" is read from the steps, never from `state`/`summary` (lifecycle/rules.ts opPresentation): the VM step
      // must be recorded as removed, else the honest heading is "not finished"
      steps: [
        { kind: 'vm', name: 'web-eu', status: 'removed', decision: 'delete', reason: null, monthlyCost: null },
        { kind: 'store-row', name: 'box record', status: 'done', decision: 'store', reason: null, monthlyCost: null },
        { kind: 'store-audit', name: 'activity log', status: 'done', decision: 'store', reason: null, monthlyCost: null },
      ],
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), acknowledged: false, seenAt: null,
      autoRetry: { count: 0, nextAt: null, stoppedReason: null }, allowed: { resume: false, cancel: false, acknowledge: false }, summary: 'Deleted web-eu.',
    });
    const onBack = vi.fn();
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={onBack} />);
    expect(await screen.findByText(/not free/i)).toBeTruthy();
    // the delete flow lives on the "Data and delete" tab (UI-P1-003-W4)
    await userEvent.click(screen.getByRole('tab', { name: 'Data and delete' }));
    // the danger-zone delete is ENABLED for admin once no unfinished delete was found, and opens a type-the-name confirm
    const del = await screen.findByRole('button', { name: /delete box/i });
    await waitFor(() => expect(del).toHaveProperty('disabled', false));
    await userEvent.click(del);
    // the confirm action stays DISABLED until the exact box name is typed
    const confirm = await screen.findByRole('button', { name: /^delete box$/i });
    expect(confirm).toHaveProperty('disabled', true);
    await userEvent.type(screen.getByLabelText(/type .* to confirm/i), 'web-eu');
    expect(confirm).toHaveProperty('disabled', false);
    await userEvent.click(confirm);
    // no data disks → no choice is sent; the result renders in place, and "Back to boxes" leaves
    await waitFor(() => expect(mt.remove).toHaveBeenCalledWith('v1', {}));
    expect(await screen.findByRole('heading', { name: /web-eu is deleted/i })).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: /back to boxes/i }));
    expect(onBack).toHaveBeenCalled();
  });

  it('a non-admin (operator) sees NO delete danger zone', async () => {
    seedHappy({ vm: { powerState: 'deallocated' } });
    render1(<SaasBoxDetail vmId="v1" role="operator" onBack={vi.fn()} />);
    expect(await screen.findByText(/not free/i)).toBeTruthy();
    await userEvent.click(screen.getByRole('tab', { name: 'Data and delete' }));
    expect(screen.queryByRole('button', { name: /delete box/i })).toBeNull();
    expect(screen.getByText('Deleting a box needs the org-admin role.')).toBeVisible();
  });

  it('error state shows Back + an alert', async () => {
    mt.get.mockRejectedValueOnce(new Error('not_found'));
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
    expect(await screen.findByText(/Couldn’t load box/i)).toBeTruthy();
    expect(screen.getByRole('button', { name: /boxes/i })).toBeTruthy();
  });

  // ── Power card: schedule render + edit ──
  it('renders the schedule (Mon–Fri) and editing it calls setSchedule (admin)', async () => {
    seedHappy();
    mt.setSchedule.mockResolvedValue(schedule({ openUk: '09:00', closeUk: '18:00' }));
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
    await openTab('Schedule and sleep');
    expect((await screen.findAllByText(/Mon–Fri 08:00–20:00 UTC/)).length).toBeGreaterThan(0);
    await userEvent.click(screen.getByRole('button', { name: /edit schedule/i }));
    const open = await screen.findByLabelText(/schedule open time/i);
    await userEvent.clear(open);
    await userEvent.type(open, '09:00');
    await userEvent.click(screen.getByRole('button', { name: /save schedule/i }));
    await waitFor(() => expect(mt.setSchedule).toHaveBeenCalledWith('v1', expect.objectContaining({ enabled: true, openUk: '09:00' })));
  });

  /** The app renders under React.StrictMode (main.tsx), which mounts, tears down and mounts again in dev. A save that
   *  succeeded at the server was dropped by a mounted flag only ever set false — no toast, the editor never closed. */
  it('under StrictMode a successful schedule save still toasts and closes the editor', async () => {
    seedHappy();
    mt.setSchedule.mockResolvedValue(schedule({ openUk: '09:00' }));
    render(<StrictMode><MantineProvider><Notifications /><SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} /></MantineProvider></StrictMode>);
    await openTab('Schedule and sleep');
    await screen.findAllByText(/Mon–Fri 08:00–20:00 UTC/);
    await userEvent.click(screen.getByRole('button', { name: /edit schedule/i }));
    await userEvent.click(await screen.findByRole('button', { name: /save schedule/i }));
    await waitFor(() => expect(mt.setSchedule).toHaveBeenCalled());
    expect(await screen.findByText(/Schedule updated/i)).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole('button', { name: /save schedule/i })).toBeNull());
  });

  /** Domain pass DA10 (2026-09-22): a full page of history says it is cut, and a short one does not. */
  it('a Timeline at the 50-entry cap says older entries are not shown; a shorter one says nothing', async () => {
    const row = (i: number) => ({ id: `a${i}`, actorUserId: 'system:reconcile', actorName: null, action: 'power-failed', detail: null, createdAt: new Date(Date.now() - i * 60_000).toISOString() });
    seedHappy({ audit: Array.from({ length: 50 }, (_, i) => row(i)) });
    const { unmount } = render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
    expect(await screen.findByText(/The latest 50 entries — older ones are not shown here/)).toBeInTheDocument();
    unmount();
    seedHappy({ audit: Array.from({ length: 3 }, (_, i) => row(i)) });
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
    await screen.findAllByText('Start or stop failed');
    expect(screen.queryByText(/older ones are not shown/)).toBeNull();
  });

  /** The window's next change (finding next-schedule-transition-unused, 2026-09-22) — restored from the legacy screen. */
  it('shows when the schedule window next opens or closes, beside the schedule', async () => {
    seedHappy({ schedule: { nextTransition: { kind: 'open', atIso: new Date(Date.now() + 14 * 3_600_000).toISOString() } } });
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
    expect(await screen.findByText(/^window opens .* \(in 14h\)$/)).toBeInTheDocument();
  });

  /** Same-model falsification T10 (2026-09-22): the dry-run and the Timeline were read once per box. */
  it('saving the schedule re-reads the "what happens next" dry-run and the Timeline — they describe the box too', async () => {
    seedHappy();
    const more = api.mt.vms as unknown as Record<string, ReturnType<typeof vi.fn>>;
    mt.setSchedule.mockResolvedValue(schedule({ openUk: '09:00' }));
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
    await openTab('Schedule and sleep');
    await screen.findAllByText(/Mon–Fri 08:00–20:00 UTC/);
    await waitFor(() => expect(more.plan).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(more.audit).toHaveBeenCalledTimes(1));
    await userEvent.click(screen.getByRole('button', { name: /edit schedule/i }));
    const open = await screen.findByLabelText(/schedule open time/i);
    await userEvent.clear(open);
    await userEvent.type(open, '09:00');
    await userEvent.click(screen.getByRole('button', { name: /save schedule/i }));
    await waitFor(() => expect(more.plan).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(more.audit).toHaveBeenCalledTimes(2));
  });

  it('keeping the box awake re-reads the dry-run and the Timeline as well (the idle cascade reaches them)', async () => {
    seedHappy();
    const more = api.mt.vms as unknown as Record<string, ReturnType<typeof vi.fn>>;
    mt.keepAwake.mockResolvedValue({ suppressedUntil: new Date(Date.now() + 3_600_000).toISOString() });
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
    await userEvent.click(await screen.findByRole('button', { name: /keep awake 60m/i }));
    await waitFor(() => expect(more.plan).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(more.audit).toHaveBeenCalledTimes(2));
  });

  it('the schedule editor has a timezone + day-set selection; saving sends the chosen days + tz', async () => {
    seedHappy();
    mt.setSchedule.mockResolvedValue(schedule());
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
    await openTab('Schedule and sleep');
    await screen.findAllByText(/Mon–Fri 08:00–20:00/);
    await userEvent.click(screen.getByRole('button', { name: /edit schedule/i }));
    // a timezone control exists (defaults to the browser zone, never bare UTC labels on the inputs)
    expect(await screen.findByLabelText('Schedule timezone')).toBeInTheDocument();
    // days derived from Mon–Fri = Weekdays; switch to Weekend then save → days [6,7] + a tz string
    await userEvent.click(screen.getByRole('radio', { name: 'Weekend' }));
    await userEvent.click(screen.getByRole('button', { name: /save schedule/i }));
    await waitFor(() => expect(mt.setSchedule).toHaveBeenCalledWith('v1', expect.objectContaining({ days: [6, 7], tz: expect.any(String) })));
  });

  it('a save that resolves AFTER Cancel does NOT toast success on the unmounted editor (codex — editor-local mounted guard)', async () => {
    seedHappy();
    let resolveSave!: (v: MtVmSchedule) => void;
    mt.setSchedule.mockReturnValue(new Promise<MtVmSchedule>((res) => { resolveSave = res; }));
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
    await openTab('Schedule and sleep');
    await userEvent.click(await screen.findByRole('button', { name: /edit schedule/i }));
    await userEvent.click(screen.getByRole('button', { name: /save schedule/i }));
    await waitFor(() => expect(mt.setSchedule).toHaveBeenCalled());
    // Cancel BEFORE the save settles → the editor unmounts (the same toggle reads "Cancel" while editing)
    await userEvent.click(screen.getByRole('button', { name: /edit schedule/i }));
    // the save now resolves — with the OWNER alive ref this used to fire the success toast on the unmounted editor
    resolveSave(schedule());
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText(/Schedule updated/i)).not.toBeInTheDocument();
  });

  it('a box with no schedule shows the always-on / manual edge state', async () => {
    seedHappy({ schedule: { enabled: false, openUk: null, closeUk: null, days: [] } });
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
    await openTab('Schedule and sleep');
    expect((await screen.findAllByText(/No schedule — always-on \/ manual/i)).length).toBeGreaterThan(0);
  });

  it('Keep awake fires keepAwake with the §4.0 side-effects (admin)', async () => {
    seedHappy();
    mt.keepAwake.mockResolvedValue({ suppressedUntil: new Date(Date.now() + 36e5).toISOString(), idleStateVersion: 2 });
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
    const keep = await screen.findByRole('button', { name: /keep awake 60m/i });
    await userEvent.click(keep);
    await waitFor(() => expect(mt.keepAwake).toHaveBeenCalledWith('v1', { minutes: 60 }));
  });

  // ── Idle auto-sleep card (M9) ──
  it('renders the Idle auto-sleep card with cost-honest copy and toggling fires setIdlePolicy', async () => {
    seedHappy();
    mt.setIdlePolicy.mockResolvedValue(idle({ policy: { ...idle().policy, enabled: false } }).policy);
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
    await openTab('Schedule and sleep');
    expect(await screen.findByText(/Idle auto-sleep/i)).toBeTruthy();
    // Cost honesty (DOMAIN §3): compute only — never $0/free.
    expect(screen.getByText(/compute only — disk \+ public IP keep billing/i)).toBeTruthy();
    const toggle = screen.getByRole('switch', { name: /sleep when idle/i });
    await userEvent.click(toggle);
    await waitFor(() => expect(mt.setIdlePolicy).toHaveBeenCalledWith('v1', { enabled: false }));
  });

  it('a k8s box shows the workload-aware auto-sleep-off warning', async () => {
    seedHappy({ idle: { workload: 'k8s', policy: { ...idle().policy, enabledWorkloads: ['interactive'] } } });
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
    await openTab('Schedule and sleep');
    // The warning Alert has a role="alert"; assert its content (the phrase appears in title + body, so scope to the alert).
    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText(/drains/i)).toBeTruthy();
    expect(within(alert).getByText(/no pods running|stops the node/i)).toBeTruthy();
  });

  // ── Workload type card ──
  it('changing the workload type fires setWorkload (admin)', async () => {
    seedHappy();
    mt.setWorkload.mockResolvedValue(undefined);
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
    await openTab('Schedule and sleep');
    // SegmentedControl renders radios; pick "Serving" → drives the idle/wake defaults.
    const serving = await screen.findByRole('radio', { name: /serving/i });
    await userEvent.click(serving);
    await waitFor(() => expect(mt.setWorkload).toHaveBeenCalledWith('v1', { workload: 'serving' as WorkloadType }));
  });

  // ── Access mode card (M10) ──
  it('renders the Access mode card and switching to private fires setAccessMode', async () => {
    seedHappy();
    mt.setAccessMode.mockResolvedValue(access({ accessMode: 'private', mgmtAccess: 'bastion', cost: { line: 'Private (Bastion) — the Bastion host bills ~$140/mo.', hasStaticIpCost: false } }));
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
    await openTab('Access');
    expect(await screen.findByText(/static public IP keeps billing/i)).toBeTruthy(); // cost honesty
    const priv = await screen.findByRole('radio', { name: /private \(bastion\)/i });
    await userEvent.click(priv);
    await waitFor(() => expect(mt.setAccessMode).toHaveBeenCalledWith('v1', { mode: 'private' }));
  });

  it('shows the STABLE DNS name + the FQDN-preferring direct-SSH endpoint when the box has a public IP', async () => {
    seedHappy(); // net() → public IP WITH a DNS label
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
    expect(await screen.findByText('web-eu.eastus.cloudapp.azure.com')).toBeTruthy(); // the DNS-name span (exact — not the ssh line)
    expect(screen.getByText(/stable across IP changes/i)).toBeTruthy();
    expect(screen.getByText(/ssh azureuser@web-eu\.eastus\.cloudapp\.azure\.com/)).toBeTruthy(); // ssh prefers the FQDN
  });

  it('mount-gates the direct-connect readout on PUBLIC mode — a private box fires no network describe + shows no endpoint', async () => {
    seedHappy({ access: { accessMode: 'private', mgmtAccess: 'bastion', cost: { line: 'Private (Bastion) — the Bastion host bills ~$140/mo.', hasStaticIpCost: false } } });
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
    await screen.findByText(/Bastion host bills/i); // the private access card mounted
    expect(screen.queryByText(/Direct SSH/i)).toBeNull();
    expect(screen.queryByText(/DNS name/i)).toBeNull();
    expect(mt.network).not.toHaveBeenCalled(); // private → the describe never fires (the readout is mount-gated on public)
  });

  // ── Enriched Spot health ──
  it('uses the current-incarnation published count and discloses missing evidence without counting legacy reports', async () => {
    seedHappy({ vm: { evictedAt: null } });
    vi.mocked(api.mt.stopSummary).mockResolvedValue({ provenance: 'durable', from: new Date(Date.now() - 30 * 86400000).toISOString(),
      to: new Date().toISOString(), confirmed: 2, provisional: 1, limited: 1, groups: 1, pendingGroups: 1, coverage: 'partial' });
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
    expect(await screen.findByText('2 confirmed in the last 30 days · coverage incomplete')).toBeTruthy();
    expect(evictionHistory).not.toHaveBeenCalled();
    expect(screen.getByText(/Pending or expired evidence is excluded/)).toBeTruthy();
  });

  it('Spot health shows THIS box\'s real eviction history — not another box\'s, not a made-up number (2026-09-19)', async () => {
    // The card used to print "3 / 30d · last recovered 51s" for every spot box with no history — both numbers invented.
    seedHappy({ vm: { evictedAt: null } });
    const at = (daysAgo: number) => new Date(Date.now() - daysAgo * 86_400_000).toISOString();
    evictionHistory.mockResolvedValue({ bySku: [], events: [
      { id: 'a', actor: 's', action: 'recovered', detail: null, createdAt: at(2), vmId: '/X/V1' }, // ids compare case-insensitively
      { id: 'b', actor: 's', action: 'evicted', detail: null, createdAt: at(2.01), vmId: '/x/v1' },
      { id: 'c', actor: 's', action: 'evicted', detail: null, createdAt: at(40), vmId: '/x/v1' }, // outside 30 days
      { id: 'd', actor: 's', action: 'evicted', detail: null, createdAt: at(1), vmId: '/x/OTHER' }, // another box
    ] });
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
    expect(await screen.findByText('1 in the last 30 days · last recovered 2d ago')).toBeTruthy();
    expect(screen.queryByText(/51s/)).toBeNull();
    // "advisory" also appears in the Workload card, so scope to the autosave sentence specifically.
    expect(screen.getByText(/On eviction: autosave is/i)).toBeTruthy();
    expect(screen.getByText(/pre-warning not guaranteed/i)).toBeTruthy();
  });

  it('a box with no history says so; a failed history read says THAT — neither becomes a number', async () => {
    seedHappy({ vm: { evictedAt: null } });
    const { unmount } = render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
    expect(await screen.findByText('0 in the last 30 days · no recovery recorded')).toBeTruthy();
    unmount();
    seedHappy({ vm: { evictedAt: null } });
    evictionHistory.mockRejectedValue(new Error('down'));
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
    expect(await screen.findByText('history unavailable right now')).toBeTruthy();
  });

  it('a box evicted right now says so, with when', async () => {
    seedHappy({ vm: { evictedAt: new Date(Date.now() - 5 * 60_000).toISOString() } });
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
    expect(await screen.findByText('now — since 5m ago, coming back')).toBeTruthy();
  });

  // ── RBAC: a viewer sees read-only, no mutating controls ──
  it('a viewer sees read-only data and NO mutating controls (RBAC)', async () => {
    seedHappy();
    render1(<SaasBoxDetail vmId="v1" role="viewer" onBack={vi.fn()} />);
    await openTab('Schedule and sleep');
    expect(await screen.findByText('web-eu')).toBeTruthy();
    // view only badge present; reads still render
    expect(screen.getAllByText(/view only/i).length).toBeGreaterThan(0);
    expect(await screen.findByText(/Idle auto-sleep/i)).toBeTruthy();
    // no mutating controls
    expect(screen.queryByRole('button', { name: /keep awake/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /edit schedule/i })).toBeNull();
    expect(screen.queryByRole('radio', { name: /serving/i })).toBeNull(); // workload segmented control hidden
    expect(screen.queryByRole('radio', { name: /private \(bastion\)/i })).toBeNull(); // access segmented control hidden
    const sleepSwitch = screen.getByRole('switch', { name: /sleep when idle/i });
    expect(sleepSwitch).toHaveProperty('disabled', true); // toggle disabled, not erroring
    // no danger zone for a non-admin
    expect(screen.queryByRole('button', { name: /delete box/i })).toBeNull();
  });

  // ── RBAC: an operator can power/access/schedule but NOT idle policy/workload ──
  it('an operator can keep-awake + set access but the idle/workload controls are admin-only', async () => {
    seedHappy();
    render1(<SaasBoxDetail vmId="v1" role="operator" onBack={vi.fn()} />);
    expect(await screen.findByRole('button', { name: /keep awake 60m/i })).toBeTruthy(); // operator+ ok
    await openTab('Access');
    expect(await screen.findByRole('radio', { name: /private \(bastion\)/i })).toBeTruthy(); // access = operator+
    await openTab('Schedule and sleep');
    // idle toggle + workload are org-admin only → disabled / not editable for operator
    const sleepSwitch = screen.getByRole('switch', { name: /sleep when idle/i });
    expect(sleepSwitch).toHaveProperty('disabled', true);
    expect(screen.queryByRole('radio', { name: /^serving$/i })).toBeNull(); // workload segmented control hidden for operator
  });

  // ── a11y: icon/toggle controls have accessible names ──
  it('a11y: the toggle and segmented controls have accessible names', async () => {
    seedHappy();
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
    await openTab('Schedule and sleep');
    expect(await screen.findByRole('switch', { name: /sleep when idle/i })).toBeTruthy();
    expect(screen.getByRole('radio', { name: /serving/i })).toBeTruthy();
    await openTab('Access');
    expect(screen.getByRole('radio', { name: /private \(bastion\)/i })).toBeTruthy();
  });

  // ── rollback on a failed mutation: the CONTROL'S FINAL VALUE must revert (codex #5.1), not just a toast ──
  it('rolls back the access segmented-control to its prior value + toasts on a failed setAccessMode', async () => {
    seedHappy();
    mt.setAccessMode.mockRejectedValueOnce(new Error('access_apply_unavailable'));
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
    await openTab('Access');
    const pub = await screen.findByRole('radio', { name: /public ip/i });
    const priv = screen.getByRole('radio', { name: /private \(bastion\)/i });
    expect(pub).toHaveProperty('checked', true); // starts public
    await userEvent.click(priv);
    await waitFor(() => expect(mt.setAccessMode).toHaveBeenCalled());
    expect(await screen.findByText(/Access mode change failed/i)).toBeTruthy();
    // FINAL VALUE reverts: still Public (the failed mutation rolled the optimistic switch back).
    await waitFor(() => expect(screen.getByRole('radio', { name: /public ip/i })).toHaveProperty('checked', true));
    expect(screen.getByRole('radio', { name: /private \(bastion\)/i })).toHaveProperty('checked', false);
  });

  it('rolls back the workload segmented-control to its prior value on a failed setWorkload', async () => {
    seedHappy(); // workload starts 'interactive' (Dev box)
    mt.setWorkload.mockRejectedValueOnce(new Error('boom'));
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
    await openTab('Schedule and sleep');
    const dev = await screen.findByRole('radio', { name: /dev box/i });
    expect(dev).toHaveProperty('checked', true);
    await userEvent.click(screen.getByRole('radio', { name: /serving/i }));
    await waitFor(() => expect(mt.setWorkload).toHaveBeenCalled());
    expect(await screen.findByText(/Workload change failed/i)).toBeTruthy();
    // FINAL VALUE reverts to Dev box (not left flipped to Serving).
    await waitFor(() => expect(screen.getByRole('radio', { name: /dev box/i })).toHaveProperty('checked', true));
    expect(screen.getByRole('radio', { name: /serving/i })).toHaveProperty('checked', false);
  });

  it('rolls back the idle toggle to its prior value on a failed setIdlePolicy', async () => {
    seedHappy(); // sleep-when-idle starts ON (enabled + interactive opted in)
    mt.setIdlePolicy.mockRejectedValueOnce(new Error('boom'));
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
    await openTab('Schedule and sleep');
    const toggle = await screen.findByRole('switch', { name: /sleep when idle/i });
    expect(toggle).toHaveProperty('checked', true);
    await userEvent.click(toggle); // optimistically OFF
    await waitFor(() => expect(mt.setIdlePolicy).toHaveBeenCalled());
    expect(await screen.findByText(/Idle policy change failed/i)).toBeTruthy();
    // FINAL VALUE reverts to ON (not left OFF).
    await waitFor(() => expect(screen.getByRole('switch', { name: /sleep when idle/i })).toHaveProperty('checked', true));
  });

  // ── codex #5.2: a spot-blocked box renders its DISTINCT spot-block class on the idle card, NOT "idle"/"off" ──
  it('a price/quota/capacity-blocked box shows the Spot-blocked phase (NOT idle) on the idle card', async () => {
    // skipped-spot-state with a start-failing skipReason (the price/quota/sku class) — the idle card must say
    // "Spot-blocked", never "Active"/"Idle"/"Off" (DOMAIN §4 — a spot start-failure is not idleness).
    seedHappy({ vm: { powerState: 'deallocated', capacityBlocked: true }, idle: { phase: 'skipped-spot-state', skipReason: 'start-failing', lastActiveAt: null, idleForMin: null } });
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
    expect(await screen.findByText(/Idle auto-sleep/i)).toBeTruthy();
    expect(screen.getByText(/Spot-blocked/i)).toBeTruthy();
    expect(screen.queryByText(/^Idle$/)).toBeNull();
  });

  // ── codex #5.3: changing the workload cascades to the IdleCard (shared idle state) WITHOUT a manual reload ──
  it('changing the workload to k8s makes the Idle card show the workload-aware warning (cross-card cascade)', async () => {
    seedHappy(); // starts interactive → no warning
    // After setWorkload succeeds, the single shared idle reload returns a k8s status → the Idle card re-warns.
    mt.setWorkload.mockResolvedValue(undefined);
    mt.idleStatus
      .mockResolvedValueOnce(idle()) // initial shared load: interactive
      .mockResolvedValue(idle({ workload: 'k8s', policy: { ...idle().policy, enabledWorkloads: ['interactive'] } })); // after reload: k8s
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
    await openTab('Schedule and sleep');
    // no warning initially (the warning title is absent for an interactive box)
    await screen.findByText(/Idle auto-sleep/i);
    expect(screen.queryByText(/auto-sleep is off by default/i)).toBeNull();
    await userEvent.click(screen.getByRole('radio', { name: /k8s/i }));
    await waitFor(() => expect(mt.setWorkload).toHaveBeenCalledWith('v1', { workload: 'k8s' }));
    // the Idle card (a DIFFERENT card) now reflects the new workload — the warning appears via the shared reload.
    // ("auto-sleep is off by default" is in the warning's title AND body, so use findAllByText; a success toast is
    // also role="alert" in Mantine, so we query by the warning's distinctive body text, not the role.)
    expect((await screen.findAllByText(/auto-sleep is off by default/i)).length).toBeGreaterThan(0);
    expect(screen.getByText(/drains/i)).toBeTruthy();
  });

  // ── codex #3: Spot health renders the REAL max-price + the DISTINCT start-block reason ──
  it('Spot health renders the real max-price (capped) and the distinct start-block reason', async () => {
    seedHappy({ vm: { powerState: 'deallocated', maxPrice: 0.2, lastStartError: 'spot_price_too_low', startBlockReason: 'The spot price is above your max-price bid — raise the max-price (retrying will not help)' } });
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
    expect(await screen.findByText(/capped at \$0\.2\/hr/i)).toBeTruthy(); // the real bid, not "on-demand"
    expect(screen.getByText(/raise the max-price/i)).toBeTruthy(); // the RIGHT action for the price class
    expect(screen.getByText(/Start blocked — spot_price_too_low/i)).toBeTruthy(); // the DISTINCT class named
  });

  it('Spot health renders up-to-on-demand for an uncapped (-1) bid', async () => {
    seedHappy({ vm: { maxPrice: -1 } });
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
    expect(await screen.findByText(/up to on-demand — never evicted on price/i)).toBeTruthy();
  });

  // ── codex #6: the schedule card degrades gracefully if the route 404s (mock-ahead of the real backend) ──
  it('W3 SSH keys card: fresh verdicts render as advisory claims; unassigned keys are a COUNT only', async () => {
    const observedAt = new Date().toISOString();
    seedHappy({ vm: { sshKeys: {
      assigned: [
        { fingerprint: 'SHA256:aaaa', label: 'laptop', verdict: 'reported-installed', observedAt },
        { fingerprint: 'SHA256:bbbb', verdict: 'not-in-last-report', observedAt },
      ],
      unassignedObservedCount: 2,
    } } });
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={() => {}} />);
    await openTab('Access');
    const card = await screen.findByRole('region', { name: /ssh keys/i });
    expect(within(card).getByText(/reported installed/i)).toBeInTheDocument(); // advisory wording, never "installed ✓"
    expect(within(card).getByText(/not in last report/i)).toBeInTheDocument();
    expect(within(card).getByText(/pasted key/i)).toBeInTheDocument(); // raw keys have no label
    expect(within(card).getByText(/2 other keys observed/i)).toBeInTheDocument(); // count, no fingerprints
    expect(within(card).getByText(/never removes it from this box/i)).toBeInTheDocument();
  });

  it('W3 SSH keys card: stale evidence reads UNKNOWN with its timestamp; never-reported reads "not reported yet"', async () => {
    seedHappy({ vm: { sshKeys: {
      assigned: [
        { fingerprint: 'SHA256:cccc', label: 'old', verdict: 'unknown', observedAt: '2026-07-19T02:00:00Z', reason: 'stale' },
        { fingerprint: 'SHA256:dddd', label: 'new', verdict: 'not-reported' },
      ],
    } } });
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={() => {}} />);
    await openTab('Access');
    const card = await screen.findByRole('region', { name: /ssh keys/i });
    expect(within(card).getByText(/unknown — last observed .* not re-verified \(stale\)/i)).toBeInTheDocument();
    expect(within(card).getByText(/not reported yet/i)).toBeInTheDocument();
  });

  it('W3 SSH keys card: hidden entirely for a pre-W3 box (no snapshot) — no false state', async () => {
    seedHappy();
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={() => {}} />);
    await screen.findByRole('heading', { name: 'web-eu' });
    expect(screen.queryByRole('region', { name: /ssh keys/i })).not.toBeInTheDocument();
  });

  it('a missing schedule route does not crash the page (degrades to “Schedule unavailable”)', async () => {
    seedHappy();
    mt.schedule.mockReset();
    mt.schedule.mockRejectedValue(new Error('mock: no handler for GET /mt/vms/v1/schedule'));
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
    await openTab('Schedule and sleep');
    expect(await screen.findByText('web-eu')).toBeTruthy(); // page still renders
    expect((await screen.findAllByText(/Schedule unavailable/i)).length).toBeGreaterThan(0);
    // no Edit affordance while the schedule is unavailable, and no crash
    expect(screen.queryByRole('button', { name: /edit schedule/i })).toBeNull();
  });

  /**
   * Owner decision D10 = `ISLET` (2026-09-09) made on-demand boxes operable, so one can now reach this screen.
   * The Spot health card used to render unconditionally, and on such a box its eviction line falls back to a
   * HARD-CODED 3 when there is no failure history — a server that can never be evicted would have been shown
   * "3 evictions in the last 30 days". Fabricated, not merely irrelevant.
   */
  it('a non-spot box gets an honest Spot-health card — and NO fabricated eviction count', async () => {
    seedHappy({ vm: { priority: 'on-demand' } });
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
    // Anchored on the CARD's own sentence, not on /on-demand/i — that word appears in several places on this
    // screen (the size/price copy among them) and a loose query matches whichever it finds first.
    expect(await screen.findByText(/spot health does not apply/i)).toBeTruthy();
    // the words that would only be true of a spot box must be absent
    expect(screen.queryByText(/never evicted on price/i)).toBeNull();
    expect(screen.queryByText(/evictions/i)).toBeNull();
    // and it still says what DOES apply, so the slot is not a dead end
    expect(screen.getByText(/scales to zero/i)).toBeTruthy();
  });

  it('an on-demand box whose start was refused says why, in its own card (ISLET (c), 2026-09-19)', async () => {
    seedHappy({ vm: { priority: 'on-demand', powerState: 'deallocated', lastStartError: 'quota', startBlockReason: 'Subscription quota exceeded — raise the vCPU/cores quota in the Azure portal' } });
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
    expect(await screen.findByText('Start blocked — quota')).toBeTruthy();
    expect(screen.getByText(/raise the vCPU\/cores quota/)).toBeTruthy();
  });

  it('a box whose type could not be read is called neither spot nor on-demand (2026-09-19)', async () => {
    seedHappy({ vm: { priority: 'unknown' } });
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
    expect(await screen.findByText(/did not report a type we recognise/)).toBeTruthy();
    expect(screen.queryByText(/spot health does not apply/i)).toBeNull(); // not the on-demand card
    expect(evictionHistory).not.toHaveBeenCalled(); // not the spot card either
  });

  it('a spot box still shows the real Spot-health card — no regression', async () => {
    seedHappy({ vm: { priority: 'spot' } });
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
    expect(await screen.findByText(/never evicted on price/i)).toBeTruthy();
    expect(screen.queryByText(/spot health does not apply/i)).toBeNull();
  });
});
/* ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
 * The two reads that were built, guarded and tested on the server and had NO caller until 2026-09-19
 * (finding `api-capabilities-unreachable-from-ui`): the dry-run on the Power card and the box Timeline.
 * ───────────────────────────────────────────────────────────────────────────────────────────────────────────── */

describe('SaasBoxDetail — "what happens next" (the reconcile dry-run)', () => {
  it('says there is nothing to do, and never presents it as a promise', async () => {
    seedHappy({ plan: { desired: 'running', actual: 'running', action: 'none', willAct: false, reason: 'steady — schedule', asOf: new Date(Date.now() - 60_000).toISOString() } });
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={() => {}} />);
    expect(await screen.findByText('Nothing to do')).toBeInTheDocument();
    expect(screen.getByText('steady — schedule')).toBeInTheDocument();
    // The freshness disclosure is the point: a dry-run read off the mirror is not a guarantee about the next tick.
    expect(screen.getByText(/the live tick can differ/)).toBeInTheDocument();
  });

  it('distinguishes "will start" from "wants to start but is HELD this tick"', async () => {
    seedHappy({ plan: { desired: 'running', actual: 'deallocated', action: 'start', willAct: true, reason: 'schedule', asOf: new Date().toISOString() } });
    const { unmount } = render1(<SaasBoxDetail vmId="v1" role="admin" onBack={() => {}} />);
    expect(await screen.findByText('Start it')).toBeInTheDocument();
    unmount();
    cleanNotifications();
    vi.clearAllMocks();

    seedHappy({ plan: { desired: 'running', actual: 'deallocated', action: 'start', willAct: false, reason: 'backing off after 6 failed starts', asOf: new Date().toISOString() } });
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={() => {}} />);
    // A suppressed action reads very differently from "nothing to do": the worker WANTS to act and is waiting.
    expect(await screen.findByText('Start it — held this tick')).toBeInTheDocument();
    expect(screen.getByText('backing off after 6 failed starts')).toBeInTheDocument();
    expect(screen.queryByText('Nothing to do')).not.toBeInTheDocument();
  });

  it('a failing dry-run degrades to a line and never takes the Power card down with it', async () => {
    seedHappy();
    (api.mt.vms as unknown as Record<string, ReturnType<typeof vi.fn>>).plan.mockRejectedValue(new Error('boom'));
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={() => {}} />);
    expect(await screen.findByText('What happens next is unavailable right now')).toBeInTheDocument();
    expect(screen.getByText('Power')).toBeInTheDocument(); // the card itself still works
  });
});

describe('SaasBoxDetail — the box Timeline', () => {
  const row = (over: Record<string, unknown> = {}) => ({
    id: 'a1', actorUserId: 'u1', actorName: 'ada', action: 'start', detail: 'manual run',
    createdAt: new Date(Date.now() - 4 * 60_000).toISOString(), ...over,
  });

  it('lists what happened to this box, naming who did it', async () => {
    seedHappy({ audit: [row(), row({ id: 'a2', action: 'schedule-change', detail: '08:00–20:00', actorName: 'grace', actorUserId: 'u2' })] });
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={() => {}} />);
    const card = (await screen.findByText('Timeline')).closest('.mantine-Card-root') as HTMLElement;
    // In the reader's words, with the server's own code kept as the element's title (timeline-plain-labels).
    expect(within(card).getByText('Started')).toHaveAttribute('title', 'start');
    expect(within(card).getByText('Schedule changed')).toBeInTheDocument();
    expect(within(card).getByText('manual run')).toBeInTheDocument();
    expect(within(card).getByText('ada')).toBeInTheDocument();
    expect(within(card).getByText('grace')).toBeInTheDocument();
  });

  it('shows the recorded actor when it names no user — a name is never invented', async () => {
    seedHappy({ audit: [row({ actorUserId: 'system:reconcile', actorName: null, action: 'stop', detail: 'window closed' })] });
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={() => {}} />);
    const card = (await screen.findByText('Timeline')).closest('.mantine-Card-root') as HTMLElement;
    expect(within(card).getByText('system:reconcile')).toBeInTheDocument();
  });

  it('renders the instant as a relative time carrying the exact one, not a raw ISO string', async () => {
    const iso = new Date(Date.now() - 4 * 60_000).toISOString();
    seedHappy({ audit: [row({ createdAt: iso })] });
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={() => {}} />);
    const card = (await screen.findByText('Timeline')).closest('.mantine-Card-root') as HTMLElement;
    expect(within(card).queryByText(iso)).not.toBeInTheDocument();
    const when = within(card).getByText('4m ago');
    expect(when.tagName).toBe('TIME');
    expect(when).toHaveAttribute('dateTime', iso); // the exact instant stays in the markup
  });

  it('says so when there is nothing yet, rather than rendering an empty card', async () => {
    seedHappy({ audit: [] });
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={() => {}} />);
    expect(await screen.findByText('Nothing recorded for this box yet.')).toBeInTheDocument();
  });

  it('a failing timeline is a candid line, never a crashed detail page', async () => {
    seedHappy();
    (api.mt.vms as unknown as Record<string, ReturnType<typeof vi.fn>>).audit.mockRejectedValue(new Error('boom'));
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={() => {}} />);
    expect(await screen.findByText('Timeline unavailable right now')).toBeInTheDocument();
    expect(screen.getByText('Power')).toBeInTheDocument();
  });
});

describe('windowChange — the window\'s next change, in the schedule\'s own zone', () => {
  const base = { enabled: true, openUk: '08:00', closeUk: '20:00', days: [1, 2, 3, 4, 5], tz: 'Europe/London' };
  const now = Date.parse('2026-09-22T10:00:00Z'); // Tue 11:00 in London
  it('names the day and time in the schedule zone, and how far away it is', () => {
    expect(windowChange({ ...base, nextTransition: { kind: 'close', atIso: '2026-09-22T19:00:00.000Z' } }, now)).toBe('window closes Tue 20:00 (in 9h)');
    expect(windowChange({ ...base, tz: 'America/New_York', nextTransition: { kind: 'open', atIso: '2026-09-23T12:00:00.000Z' } }, now)).toBe('window opens Wed 08:00 (in 26h)');
    expect(windowChange({ ...base, nextTransition: { kind: 'open', atIso: '2026-09-22T10:25:00.000Z' } }, now)).toBe('window opens Tue 11:25 (in 25 min)');
    expect(windowChange({ ...base, nextTransition: { kind: 'open', atIso: '2026-09-28T07:00:00.000Z' } }, now)).toBe('window opens Mon 08:00 (in 6d)');
  });
  it('nothing to say → null: no transition, an unreadable instant, or a zone this browser cannot render', () => {
    expect(windowChange({ ...base, nextTransition: null }, now)).toBeNull();
    expect(windowChange({ ...base }, now)).toBeNull();
    expect(windowChange({ ...base, nextTransition: { kind: 'open', atIso: 'garbled' } }, now)).toBeNull();
    expect(windowChange({ ...base, tz: 'Mars/Phobos', nextTransition: { kind: 'open', atIso: '2026-09-23T07:00:00.000Z' } }, now)).toBeNull();
  });
});

describe('SaasBoxDetail — tag drift (a quarantined box)', () => {
  const QUARANTINED: Partial<MtVm> = { powerState: 'deallocated', quarantinedAt: new Date(Date.now() - 3_600_000).toISOString(), quarantineReason: 'tag-drift' };
  const readopt = (api.mt.vms as unknown as { readopt: ReturnType<typeof vi.fn> }).readopt;

  it('an admin is told why the box is outside management and gets Re-adopt instead of a power button; success reloads it in place', async () => {
    seedHappy({ vm: QUARANTINED });
    readopt.mockResolvedValue(vm({ powerState: 'deallocated', quarantinedAt: null }));
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
    expect(await screen.findByText(/Quarantined — outside management/)).toBeTruthy();
    expect(screen.getAllByText(/workspace tag changed outside the app/).length).toBeGreaterThan(0);
    expect(screen.queryByText(/tag-drift/)).toBeNull(); // the worker's code is never shown raw
    expect(screen.queryByRole('button', { name: /wake now/i })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /re-adopt/i }));
    await waitFor(() => expect(readopt).toHaveBeenCalledWith('v1'));
    await waitFor(() => expect(screen.queryByText(/Quarantined — outside management/)).toBeNull());
  });

  it('a REFUSED re-adopt (another org holds the VM, or it is gone) keeps the box quarantined and says why', async () => {
    seedHappy({ vm: QUARANTINED });
    readopt.mockRejectedValue(new Error('not an unmanaged VM in this subscription (already managed by another org, or gone)'));
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
    await userEvent.click(await screen.findByRole('button', { name: /re-adopt/i }));
    expect(await screen.findByText(/Re-adopt failed/)).toBeTruthy();
    expect(screen.getByText(/already managed by another org, or gone/)).toBeTruthy();
    expect(screen.getByText(/Quarantined — outside management/)).toBeTruthy();
  });

  it('an operator sees that an admin must re-adopt it — no Re-adopt button', async () => {
    seedHappy({ vm: QUARANTINED });
    render1(<SaasBoxDetail vmId="v1" role="operator" onBack={vi.fn()} />);
    expect(await screen.findByText(/An admin must re-adopt it/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /re-adopt/i })).toBeNull();
  });
});

describe('SaasBoxDetail — the backoff notice (information only; RETRY=REMOVE, DEC-2026-10-21-OCT)', () => {
  it('a capacity-blocked box in backoff says when the next attempt is and how many failed — and offers NO "force retry"', async () => {
    seedHappy({ vm: { powerState: 'deallocated', capacityBlocked: true, lastStartError: 'capacity', backoffActive: true, retryCount: 3, nextRetryAt: new Date(Date.now() + 6 * 60_000).toISOString() } });
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
    expect(await screen.findByText(/Next start attempt about [56] min/)).toBeTruthy();
    expect(screen.getByText(/3 start attempts failed in a row/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /force retry/i })).toBeNull();
  });

  it('an ACCEPTED start shows "Start accepted" with the previous failure, and no "Start blocked" alert', async () => {
    seedHappy({ vm: { powerState: 'deallocated', priority: 'spot', lastStartError: null, startBlockReason: null, startAcceptedAt: new Date(Date.now() - 60_000).toISOString(), priorStartError: 'capacity' } });
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
    expect(await screen.findByText('Start accepted — waiting for Azure to report it running')).toBeTruthy();
    expect(screen.getByText('Start accepted')).toBeTruthy();
    expect(screen.getByText(/Previous failure: capacity/)).toBeTruthy();
    expect(screen.queryByText(/Start blocked/)).toBeNull();
  });

  it('over an hour reads in hours and minutes (90 min → 1 h 30 min, not the old rounded 2 h 30 m)', async () => {
    seedHappy({ vm: { powerState: 'deallocated', lastStartError: 'capacity', backoffActive: true, retryCount: 6, nextRetryAt: new Date(Date.now() + 90 * 60_000 + 20_000).toISOString() } });
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
    expect(await screen.findByText(/Next start attempt about 1 h 30 min/)).toBeTruthy();
  });

  it('a quota / price / SKU block says an action outside the app is needed, not a failure count of zero', async () => {
    seedHappy({ vm: { powerState: 'deallocated', quotaBlocked: true, lastStartError: 'quota', backoffActive: true, retryCount: 0, nextRetryAt: new Date(Date.now() + 20 * 60_000).toISOString() } });
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
    expect(await screen.findByText(/needs an action outside the app/)).toBeTruthy();
    expect(screen.queryByText(/0 start attempts/)).toBeNull();
  });

  it('an ON-DEMAND box in backoff shows the countdown and the neutral sentence (no class on record)', async () => {
    seedHappy({ vm: { priority: 'on-demand', powerState: 'deallocated', lastStartError: null, backoffActive: true, retryCount: 2, nextRetryAt: new Date(Date.now() + 3 * 60_000).toISOString() } });
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
    expect(await screen.findByText(/Next start attempt about [23] min/)).toBeTruthy();
    expect(screen.getByText(/2 start attempts failed in a row\. The worker waits longer after each one \(up to 30 minutes\) before trying again\./)).toBeTruthy();
    expect(screen.queryByText(/capacity is short/)).toBeNull();
  });

  it('an unreadable retry time says "soon" — never "NaN min"', async () => {
    seedHappy({ vm: { powerState: 'deallocated', lastStartError: 'capacity', backoffActive: true, retryCount: 2, nextRetryAt: 'not-a-date' } });
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
    expect(await screen.findByText(/Next start attempt soon/)).toBeTruthy();
    expect(screen.queryByText(/NaN/)).toBeNull();
  });
});

describe('SaasBoxDetail — the ownership operation panel and the re-adopt refusal (design §13.13 AC12, §14.5)', () => {
  const OP = '01HZX3K9R5WQ4T8V2B6N7M0P1D';
  const op = (over: Partial<NonNullable<MtVm['ownershipOperation']>> = {}): NonNullable<MtVm['ownershipOperation']> =>
    ({ v: 1, operationId: OP, request: 'release', state: 'running', phase: 'tag-issued', resolvableAt: null, ...over });
  const QUARANTINED: Partial<MtVm> = { powerState: 'deallocated', quarantinedAt: new Date(Date.now() - 3_600_000).toISOString(), quarantineReason: 'tag-drift' };
  const readopt = (api.mt.vms as unknown as { readopt: ReturnType<typeof vi.fn> }).readopt;
  const refused = (body: Record<string, unknown>) => Object.assign(new Error(String(body.message)), { name: 'ApiError', status: 409, body });

  it('no operation → no panel and the power button works as before', async () => {
    seedHappy();
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
    await screen.findByText('web-eu');
    expect(screen.queryByText(/Ownership change/)).toBeNull();
    expect((await screen.findAllByRole('button', { name: /^stop$/i }))[0]).not.toBeDisabled();
  });

  it('a RUNNING operation says what and which phase and never shows the operation id — and leaves POWER alone (the api does not gate it)', async () => {
    seedHappy({ vm: { ownershipOperation: op() } });
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
    expect(await screen.findByText('Ownership change in progress')).toBeTruthy();
    expect(screen.getByText('A release is in progress (phase tag-issued). Re-adopt and Stop managing are paused until it finishes.')).toBeTruthy();
    expect(document.body.textContent).not.toContain(OP);
    for (const stop of await screen.findAllByRole('button', { name: /^stop$/i })) expect(stop).not.toBeDisabled();
    expect(screen.getByRole('button', { name: /^Manage/ })).not.toBeDisabled(); // only its release entry is paused (BoxOperations.test)
  });

  it('a change-unconfirmed operation says when the app re-checks (UTC); power stays enabled', async () => {
    seedHappy({ vm: { ownershipOperation: op({ state: 'change-unconfirmed', resolvableAt: new Date(Date.now() + 600_000).toISOString() }) } });
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
    expect(await screen.findByText('Ownership change not confirmed')).toBeTruthy();
    expect(screen.getByText(/A change to this VM's tags is not yet confirmed — the app re-checks after \d\d:\d\d UTC\./)).toBeTruthy();
    expect((await screen.findAllByRole('button', { name: /^stop$/i }))[0]).not.toBeDisabled();
  });

  it('an unfinished re-adopt tells the admin to retry Re-adopt (which stays enabled) or ask an org-admin to abandon it', async () => {
    seedHappy({ vm: { ...QUARANTINED, ownershipOperation: op({ request: 'readopt', state: 'unfinished', phase: 'children' }) } });
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
    expect(await screen.findByText('Ownership change unfinished')).toBeTruthy();
    expect(screen.getByText('A re-adopt did not finish (stopped at phase children). Retry Re-adopt to resume it, or ask an org-admin to abandon it.')).toBeTruthy();
    expect(screen.getByRole('button', { name: /re-adopt/i })).not.toBeDisabled();
  });

  it.each([
    ['running', { state: 'running' as const }],
    ['change-unconfirmed', { state: 'change-unconfirmed' as const, resolvableAt: new Date(Date.now() + 600_000).toISOString() }],
  ])('a %s operation pauses Re-adopt with the reason (the api answers 409), and a click sends nothing', async (_n, over) => {
    seedHappy({ vm: { ...QUARANTINED, ownershipOperation: op({ request: 'readopt', ...over }) } });
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
    await screen.findByText(/Ownership change/);
    const btn = screen.getByRole('button', { name: /^re-adopt$/i });
    expect(btn).toBeDisabled();
    expect(btn.getAttribute('aria-description')).toMatch(/in progress on this VM|not yet confirmed/);
    await userEvent.click(btn);
    expect(readopt).not.toHaveBeenCalled();
  });

  it('an unfinished re-adopt of ANOTHER kind (a release) pauses Re-adopt; an unfinished RE-ADOPT leaves it enabled (it resumes)', async () => {
    seedHappy({ vm: { ...QUARANTINED, ownershipOperation: op({ request: 'release', state: 'unfinished', phase: 'tag-issued' }) } });
    const { unmount } = render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
    await screen.findByText('Ownership change unfinished');
    expect(screen.getByRole('button', { name: /^re-adopt$/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /^re-adopt$/i }).getAttribute('aria-description')).toContain('An unfinished release must be finished first');
    unmount();
    seedHappy({ vm: { ...QUARANTINED, ownershipOperation: op({ request: 'readopt', state: 'unfinished', phase: 'children' }) } });
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
    await screen.findByText('Ownership change unfinished');
    expect(screen.getByRole('button', { name: /^re-adopt$/i })).not.toBeDisabled();
  });

  it.each([
    ['the proof refusal', { statusCode: 409, message: 'another organization or tool owns this machine now', code: 'readopt-refused', reason: 'other-owner' }, 'Re-adopt refused — another organization or tool owns this machine now'],
    ['the ambiguity', { statusCode: 409, message: 'the app cannot decide who owns this machine — contact support', code: 'ownership-ambiguous' }, 'Re-adopt refused — the app cannot decide who owns this machine — contact support'],
  ])('%s is shown IN PLACE with the server\'s words (no toast), and the box stays quarantined', async (_n, body, line) => {
    seedHappy({ vm: QUARANTINED });
    readopt.mockRejectedValue(refused(body));
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
    await userEvent.click(await screen.findByRole('button', { name: /re-adopt/i }));
    expect(await screen.findByText('Re-adopt not done')).toBeTruthy();
    expect(screen.getByText(line)).toBeTruthy();
    expect(screen.queryByText(/Re-adopt failed/)).toBeNull();
    expect(screen.getByText(/Quarantined — outside management/)).toBeTruthy();
    expect(screen.getByRole('button', { name: /re-adopt/i })).not.toBeDisabled(); // the admin may try again after fixing it
  });

  it('every reason of the contract renders its own words in place', async () => {
    const { REFUSAL_WORDS, READOPT_REFUSAL_REASONS } = await import('@idlezero/web-mock');
    for (const reason of READOPT_REFUSAL_REASONS) {
      seedHappy({ vm: QUARANTINED });
      readopt.mockRejectedValue(refused({ statusCode: 409, message: REFUSAL_WORDS[reason], code: 'readopt-refused', reason }));
      const { unmount } = render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
      await userEvent.click(await screen.findByRole('button', { name: /re-adopt/i }));
      expect(await screen.findByText(`Re-adopt refused — ${REFUSAL_WORDS[reason]}`)).toBeTruthy();
      unmount();
    }
  });

  it('an UNCONFIRMED write shows the panel wording in place and re-reads the box so its operation appears', async () => {
    const until = new Date(Date.now() + 600_000).toISOString();
    seedHappy({ vm: QUARANTINED });
    readopt.mockRejectedValue(refused({ statusCode: 409, message: `a change to this VM's tags is not yet confirmed — the app settles it from a fresh read after ${until} (operation ${OP})`, code: 'ownership-write-unconfirmed', operationId: OP, request: 'readopt', resolvableAt: until }));
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
    await screen.findByText(/Quarantined — outside management/);
    mt.get.mockResolvedValue(vm({ ...QUARANTINED, ownershipOperation: op({ request: 'readopt', state: 'change-unconfirmed', resolvableAt: until }) }));
    await userEvent.click(screen.getByRole('button', { name: /re-adopt/i }));
    expect(await screen.findByText('Ownership change not confirmed')).toBeTruthy();
    expect(screen.getAllByText(/the app re-checks after \d\d:\d\d UTC/).length).toBe(2); // the panel and the refusal say it the same way
    expect(document.body.textContent).not.toContain(OP);
    expect(screen.getByText(/Quarantined — outside management/)).toBeTruthy();
  });

  it('a failure that is NOT an ownership refusal keeps the toast (generic error path unchanged)', async () => {
    seedHappy({ vm: QUARANTINED });
    readopt.mockRejectedValue(Object.assign(new Error('boom'), { status: 500, body: { message: 'boom' } }));
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
    await userEvent.click(await screen.findByRole('button', { name: /re-adopt/i }));
    expect(await screen.findByText(/Re-adopt failed/)).toBeTruthy();
    expect(screen.queryByText('Re-adopt not done')).toBeNull();
  });
});

/* ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
 * UI-P1-003-W4 — the Mock 2 machine detail: header, "Why is it in this state?", four tabs, folded Advanced operations.
 * ───────────────────────────────────────────────────────────────────────────────────────────────────────────── */
describe('SaasBoxDetail — Mock 2 layout (UI-P1-003-W4)', () => {
  const inHours = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
  const why = async () => (await screen.findByTestId('why-line')).textContent ?? '';

  it('running: the header names the box, cloud, region, size and state with Stop; the why line says the window is open', async () => {
    seedHappy({ vm: { computeRatePerHr: 0.05, idleRatePerHr: 0.012 }, schedule: { nextTransition: { kind: 'close', atIso: inHours(10) } } });
    render1(<SaasBoxDetail vmId="v1" role="operator" onBack={vi.fn()} />);
    expect(await screen.findByRole('heading', { name: 'web-eu' })).toBeVisible();
    expect(screen.getByText('Azure')).toBeVisible();
    expect(screen.getByText('eastus · F8 · spot')).toBeVisible();
    expect(screen.getAllByText('Running')[0]).toBeVisible();
    expect(screen.getAllByRole('button', { name: /^stop$/i })[0]).toBeVisible();
    await waitFor(async () => expect(await why()).toMatch(/^Running inside its schedule window; it goes to sleep when the window closes .* \(in 10h\)\.$/));
    // cost now: every component named, network excluded
    const cost = screen.getByRole('region', { name: 'Cost' });
    expect(within(cost).getByText('$0.062/hr')).toBeVisible();
    expect(within(cost).getByText(/compute \$0\.050\/hr \+ disk and public IP \$0\.012\/hr · network excluded/)).toBeVisible();
    expect(within(cost).getAllByText('—')[0]).toBeVisible(); // this month: unknown on this screen, never $0
  });

  it('asleep: the why line says the window is closed and that disk + IP still bill; cost now is the disk + IP rate', async () => {
    seedHappy({ vm: { powerState: 'deallocated', idleRatePerHr: 0.012 }, schedule: { nextTransition: { kind: 'open', atIso: inHours(14) } } });
    render1(<SaasBoxDetail vmId="v1" role="operator" onBack={vi.fn()} />);
    await waitFor(async () => expect(await why()).toMatch(/^Asleep because the schedule window is closed; it wakes when the window opens .* \(in 14h\)\. Compute is off, but the disk and public IP still bill\.$/));
    expect(screen.getAllByRole('button', { name: /wake now/i })[0]).toBeVisible();
    const cost = screen.getByRole('region', { name: 'Cost' });
    expect(within(screen.getByTestId('cost-now')).getByText('$0.012/hr')).toBeVisible();
    expect(within(cost).getByText(/disk and public IP, which keep billing while it is down · network excluded/)).toBeVisible();
  });

  it('capacity: the why line names spot capacity and the retry cadence, and promises no on-demand fallback; Retry is the action', async () => {
    seedHappy({ vm: { powerState: 'deallocated', capacityBlocked: true, lastStartError: 'capacity' } });
    render1(<SaasBoxDetail vmId="v1" role="operator" onBack={vi.fn()} />);
    const line = await why();
    expect(line).toContain('Azure has no spot capacity for F8 in eastus right now');
    expect(line).toContain('waiting longer after each failed attempt (up to 30 minutes)');
    expect(line).toContain('never switches to on-demand on its own');
    expect(line).not.toMatch(/max price|quota|evict/i);
    expect(screen.getAllByRole('button', { name: /^retry$/i })[0]).toBeVisible();
  });

  it('max price: the why line names the cap you set and what to change; the primary action opens the existing max-price dialog', async () => {
    seedHappy({ vm: { powerState: 'deallocated', lastStartError: 'spot_price_too_low', maxPrice: 0.2 } });
    render1(<SaasBoxDetail vmId="v1" role="operator" onBack={vi.fn()} />);
    const line = await why();
    expect(line).toContain('above the max price you set ($0.2/hr)');
    expect(line).toContain('Raise the max price');
    expect(line).not.toMatch(/capacity|quota|evict/i);
    await userEvent.click(screen.getByRole('button', { name: 'Change max price…' }));
    expect(await screen.findByRole('dialog', { name: /Change the max price — web-eu/ })).toBeVisible();
  });

  it('evicted: the why line says 30-second notice, the disk is kept and billing, and the open window retries it', async () => {
    seedHappy({ vm: { powerState: 'deallocated', evictedAt: new Date(Date.now() - 5 * 60_000).toISOString() }, schedule: { nextTransition: { kind: 'close', atIso: inHours(3) } } });
    render1(<SaasBoxDetail vmId="v1" role="operator" onBack={vi.fn()} />);
    await waitFor(async () => expect(await why()).toBe('Azure took the spot capacity back (an eviction, announced 30 seconds ahead). The disk is kept and keeps billing. The schedule window is open, so the worker tries to start it again.'));
  });

  it('quota: the why line says WHICH quota (the regional spot vCPU limit)', () => {
    const v = vm({ powerState: 'deallocated', quotaBlocked: true, lastStartError: 'quota' });
    expect(whyLine(v, boxStatus(v), null)).toContain("the subscription's spot vCPU limit in eastus is used up");
  });

  it('the tabs carry the existing content: Data and delete, Clone (the existing dialog), History (the Timeline)', async () => {
    seedHappy();
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
    await screen.findByRole('heading', { name: 'web-eu' });
    expect(screen.getByRole('tab', { name: 'Overview' })).toHaveAttribute('aria-selected', 'true');

    await userEvent.click(screen.getByRole('tab', { name: 'Data and delete' }));
    expect(await screen.findByText(/Disks bill every month, including while the box is stopped/)).toBeVisible(); // the Storage card
    expect(screen.getByRole('button', { name: 'Take a snapshot…' })).toBeVisible();
    expect(await screen.findByRole('button', { name: /delete box/i })).toBeVisible();

    await userEvent.click(screen.getByRole('tab', { name: 'Clone' }));
    expect(screen.getByText('Check before you clone')).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'Clone…' }));
    expect(await screen.findByRole('dialog', { name: /Clone this box — web-eu/ })).toBeVisible();
    await userEvent.keyboard('{Escape}');

    await userEvent.click(screen.getByRole('tab', { name: 'History' }));
    expect(await screen.findByText('Timeline')).toBeVisible();
    expect(screen.getByText('Nothing recorded for this box yet.')).toBeVisible();
  });

  it('advanced operations are folded until opened, and the risky ones say so in words', async () => {
    seedHappy();
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
    const toggle = await screen.findByRole('button', { name: /advanced operations/i });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('button', { name: 'Reimage…' })).toBeNull(); // folded
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const reimage = await screen.findByRole('button', { name: 'Reimage…' });
    const row = reimage.closest('.mantine-Group-root') as HTMLElement;
    expect(within(row).getByText('Risky')).toBeInTheDocument();
    expect(within(row).getByText(/wipes the OS disk/)).toBeInTheDocument();
  });

  it('has Mock 2\'s seven tabs, in its order', async () => {
    seedHappy();
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
    await screen.findByRole('heading', { name: 'web-eu' });
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['Overview', 'Schedule and sleep', 'Access', 'Spot', 'Data and delete', 'Clone', 'History']);
    await openTab('Spot');
    expect(await screen.findByText(/up to on-demand — never evicted on price/i)).toBeVisible();
    expect(screen.getByRole('region', { name: 'Stop causes' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Change max price…' })).toBeVisible();
  });

  it('the why box shows on the Overview only, as in the mock', async () => {
    seedHappy();
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
    expect(await screen.findByRole('region', { name: 'Why is it in this state?' })).toBeVisible();
    await openTab('Access');
    expect(screen.queryByRole('region', { name: 'Why is it in this state?' })).toBeNull();
    await openTab('Overview');
    expect(screen.getByRole('region', { name: 'Why is it in this state?' })).toBeVisible();
  });

  it('this month is the box\'s month-to-date estimate from /mt/cost/:vmId, with its scope; a role without cost sees "—"', async () => {
    seedHappy({ cost: costRow({ liveEstimate: 3.3, storageIncomplete: true, leftManagementAt: '2026-11-14T10:00:00Z' }) });
    render1(<SaasBoxDetail vmId="v1" role="admin" onBack={vi.fn()} />);
    const month = await screen.findByTestId('cost-month');
    expect((api.mt.cost as unknown as { vm: ReturnType<typeof vi.fn> }).vm).toHaveBeenCalledWith('v1');
    expect(await within(month).findByText('$3.30')).toBeVisible();
    expect(within(month).getByText('estimate so far this month · compute + disk + public IP · network excluded · approximate: disk and public IP are not all priced · counted until 14 Nov 2026, when it left management')).toBeVisible();
    cleanup();
    seedHappy();
    render1(<SaasBoxDetail vmId="v1" role="operator" onBack={vi.fn()} />);
    const m2 = await screen.findByTestId('cost-month');
    expect(within(m2).getByText('—')).toBeVisible();
    expect(within(m2).getByText('your role does not see cost')).toBeVisible();
    expect((api.mt.cost as unknown as { vm: ReturnType<typeof vi.fn> }).vm).toHaveBeenCalledTimes(1); // only the admin render read it — no cost read for operator
  });
});
