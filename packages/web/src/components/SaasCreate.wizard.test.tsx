import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import { Notifications } from '@mantine/notifications';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { handle, resetMockState, setRole, setScenario } from '@idlezero/web-mock';
import { AuthContext } from '../auth';
import { api } from '../api';
import { installMockFetch } from '../test-utils';
import { SaasCreate } from './SaasCreate';

// UI-P1-003 wave 6 — the guided "New machine" wizard (Mock 2), on the REAL mock handlers (the code the running prototype
// uses), so the size prices, the estimate and the create request are the design's, not a stub's.

const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl me@laptop';

function mount(ui: ReactElement = <SaasCreate role="admin" />) {
  resetMockState();
  setRole('admin');
  setScenario('healthy');
  handle('POST', '/billing/upgrade', { tier: 'professional' }); // the seeded org is at its plan's cap
  handle('GET', '/billing/me', undefined);
  installMockFetch();
  const auth = { user: { username: 'admin', role: 'admin' }, ready: true, login: async () => {}, logout: async () => {}, ssoAvailable: false, ssoLogin: () => {} };
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <MantineProvider theme={{ respectReducedMotion: true }}>
      <Notifications />
      <AuthContext.Provider value={auth}><QueryClientProvider client={qc}>{ui}</QueryClientProvider></AuthContext.Provider>
    </MantineProvider>,
  );
}
const posts = () => (global.fetch as unknown as { mock: { calls: Array<[string, RequestInit?]> } }).mock.calls
  .filter(([url, init]) => String(url).endsWith('/mt/vms') && (init?.method ?? 'GET') === 'POST')
  .map(([, init]) => JSON.parse(String(init?.body)) as Record<string, unknown>);
const boxes = () => handle('GET', '/mt/vms', undefined).body as Array<{ id: string; name: string; environment?: string; workload?: string }>;
const stepLine = (n: number, label: string) => screen.getByText(`Step ${n} / 5 · ${label}`);
const cont = () => userEvent.click(screen.getByRole('button', { name: 'Continue' }));
const chip = (group: string, label: string) => userEvent.click(within(screen.getByRole('group', { name: group })).getByLabelText(label));

/** Step 2: a web API with PostgreSQL for a small team, data on the machine, restarts on its own → Medium (D4as_v5) + 128 GiB. */
async function answerWebWithPostgres() {
  await chip('What will you run?', 'Website / API');
  await chip('What will you run?', 'Database');
  await chip('Which technologies?', 'PostgreSQL');
  await chip('How many people use it at the same time?', '2–10 people');
  await chip('Does the data live on this machine?', 'Yes, the database is here');
  await chip('Does your app cope with interruptions?', 'Yes, it restarts on its own');
}

/** Step 2: remote development for a small team, data on the machine → Small (D2as_v5) + 128 GiB, workload type interactive. */
async function answerRemoteIde() {
  await chip('What will you run?', 'Remote development (IDE)');
  await chip('How many people use it at the same time?', '2–10 people');
  await chip('Does the data live on this machine?', 'Yes, the database is here');
  await chip('Does your app cope with interruptions?', 'Yes, it restarts on its own');
}

/** Steps 2–5 with the remote-IDE answers, then fill Advanced settings and press Create machine. */
async function createDevBox(name: string, atStep5?: () => Promise<void>) {
  await cont();
  await answerRemoteIde();
  await cont(); await cont(); await cont();
  if (atStep5) await atStep5();
  expect(screen.getByRole('button', { name: 'Create machine' })).toBeDisabled();
  expect(screen.getByText(/Before creating: .*a name.*an SSH public key/)).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: /Advanced settings/ }));
  await userEvent.type(screen.getByLabelText(/box name/i), name);
  await userEvent.click(screen.getByLabelText(/ssh public key/i));
  await userEvent.paste(KEY);
  const cidr = screen.getByLabelText(/ssh allowed from/i);
  if (!(cidr as HTMLInputElement).value) await userEvent.type(cidr, '203.0.113.7/32');
  await waitFor(() => expect(screen.getByRole('button', { name: 'Create machine' })).toBeEnabled());
  await userEvent.click(screen.getByRole('button', { name: 'Create machine' }));
  await screen.findByText(/Create another/);
}

beforeEach(() => { localStorage.clear(); sessionStorage.clear(); });
afterEach(() => { localStorage.clear(); sessionStorage.clear(); vi.restoreAllMocks(); });

describe('the guided "New machine" wizard (UI-P1-003 W6, Mock 2)', () => {
  it('opens on step 1 and advances through the five steps, each marked current, with the "Your choices" aside filling in', async () => {
    mount();
    expect(stepLine(1, 'Purpose')).toBeInTheDocument();
    const steps = within(screen.getByRole('navigation', { name: 'Wizard steps' }));
    expect(steps.getByRole('button', { name: 'Step 1: Purpose' })).toHaveAttribute('aria-current', 'step');
    const aside = within(screen.getByRole('complementary', { name: 'Your choices' }));
    expect(aside.getByText('Development')).toBeInTheDocument();
    expect(aside.getByText('Calculated once a size is chosen.')).toBeInTheDocument();
    expect(await screen.findByText(/Machines: \d+ · no limit on your plan|Machine limit: \d+ \/ \d+/)).toBeInTheDocument();

    await cont();
    expect(stepLine(2, 'What will you run')).toBeInTheDocument();
    await cont();
    expect(stepLine(3, 'Our recommendation')).toBeInTheDocument();
    expect(steps.getByRole('button', { name: 'Step 3: Our recommendation' })).toHaveAttribute('aria-current', 'step');
    expect(steps.getByRole('button', { name: 'Step 1: Purpose (done)' })).toBeInTheDocument();
    await cont();
    expect(stepLine(4, 'Your data')).toBeInTheDocument();
    await cont();
    expect(stepLine(5, 'Time and summary')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull(); // the last step creates instead
    expect(screen.getByRole('button', { name: 'Create machine' })).toBeInTheDocument();
    expect(aside.getByText('Weekdays 08:00–20:00')).toBeInTheDocument();
    expect(screen.getByText('Creating a new machine on AWS is not available yet; existing AWS machines can be powered and scheduled.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(stepLine(4, 'Your data')).toBeInTheDocument();
  });

  it('Production warns that spot can be taken back and asks for an explicit choice — on-demand is never automatic', async () => {
    mount();
    await userEvent.click(screen.getByRole('button', { name: /^Production/ }));
    const warn = within(screen.getByRole('region', { name: 'Spot interruption warning' }));
    expect(warn.getByText(/30-second notice/)).toBeInTheDocument();
    // the ratio is the size-price API's on-demand ÷ spot for the selected size (mock: $0.086 ÷ $0.018 → 4.8)
    expect(await warn.findByLabelText('Choose on-demand knowingly · ~4.8× more expensive')).not.toBeChecked();
    expect(warn.getByLabelText('Stay on spot, I accept interruptions')).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled(); // no silent default
    expect(within(screen.getByRole('complementary', { name: 'Your choices' })).getByText('Spot')).toBeInTheDocument();

    await userEvent.click(warn.getByLabelText('Stay on spot, I accept interruptions'));
    expect(screen.getByRole('button', { name: 'Continue' })).toBeEnabled();
    await userEvent.click(warn.getByLabelText(/Choose on-demand knowingly/));
    expect(within(screen.getByRole('complementary', { name: 'Your choices' })).getByText('On-demand')).toBeInTheDocument();
    // leaving production returns the purchase to spot: on-demand is only ever the production answer
    await userEvent.click(screen.getByRole('button', { name: /^Development/ }));
    expect(screen.queryByRole('region', { name: 'Spot interruption warning' })).toBeNull();
    expect(within(screen.getByRole('complementary', { name: 'Your choices' })).getByText('Spot')).toBeInTheDocument();
  });

  it('step 3 offers three sizes with their hourly spot and on-demand prices, and "—" (never $0) when a price is unknown', async () => {
    mount();
    const real = api.mt.cost.sizePrice!;
    vi.spyOn(api.mt.cost, 'sizePrice').mockImplementation((region, size) =>
      size === 'Standard_D8as_v5' ? Promise.reject(new Error('price unavailable')) : real(region, size));
    await cont();
    await answerWebWithPostgres();
    await cont();
    const small = await screen.findByRole('button', { name: 'Small: 2 vCPU, 8 GiB (Standard_D2as_v5)' });
    const rec = screen.getByRole('button', { name: 'Recommended: Medium: 4 vCPU, 16 GiB (Standard_D4as_v5)' });
    const large = screen.getByRole('button', { name: 'Large: 8 vCPU, 32 GiB (Standard_D8as_v5)' });
    expect(rec).toHaveAttribute('aria-pressed', 'true'); // arriving here applied the recommendation
    expect(await within(small).findByText('$0.018/hr')).toBeInTheDocument();
    expect(within(small).getByText('on-demand $0.086/hr')).toBeInTheDocument();
    expect(await within(rec).findByText('$0.036/hr')).toBeInTheDocument();
    expect(within(rec).getByText('on-demand $0.172/hr')).toBeInTheDocument();
    expect(await within(large).findByText('—')).toBeInTheDocument();
    expect(within(large).queryByText(/\$0\.00/)).toBeNull();
    expect(screen.getByText('Why Medium?')).toBeInTheDocument();
    expect(screen.getByText('A database on this machine wants memory for its cache.')).toBeInTheDocument();
    await userEvent.click(small);
    expect(small).toHaveAttribute('aria-pressed', 'true');
    expect(within(screen.getByRole('complementary', { name: 'Your choices' })).getByText('Small · 2 vCPU · 8 GiB')).toBeInTheDocument();
  });

  it('step 5 itemises the monthly estimate — compute from the schedule hours, disk, public IP — and says network is excluded', async () => {
    mount();
    await cont();
    await answerWebWithPostgres();
    await cont(); await cont(); await cont();
    const est = within(screen.getByRole('region', { name: 'Estimated monthly cost' }));
    // mock rates: D4as_v5 spot $0.036/hr (the SAME rate the size cards quote — GET /mt/cost/sizes); 64 + 128 GiB Premium
    // SSD = $25.92/mo; static IP $0.005/hr = $3.65/mo; weekdays 08:00–20:00 = 60 of 168 hours → 261 h a month →
    // compute $26.28 × 60/168 = $9.39
    expect(await est.findByText('Compute $9.39 (261 h at the spot rate)')).toBeInTheDocument();
    expect(await est.findByText('Public IP $3.65')).toBeInTheDocument();
    expect(est.getByText('Disk $25.92')).toBeInTheDocument();
    expect(est.getByText('≈ $39 / month')).toBeInTheDocument();
    expect(est.getByText('Network excluded (billed separately; appears only in billed figures).')).toBeInTheDocument();
    expect(est.getByText('While asleep, disk + IP still bill ~$0.041/hr.')).toBeInTheDocument();
    expect(within(screen.getByRole('complementary', { name: 'Your choices' })).getByText(/network excluded/)).toBeInTheDocument();
    // UI-F-005: a serving box (step-2 answers) gets no 30/60 idle sleep at create; the note names the workload type it applies
    expect(screen.getByText(/Serving and cluster boxes stay awake unless the organisation’s idle default includes that workload \(this one: Serving, from your answers on step 2\)/)).toBeInTheDocument();
  });

  it('Create runs the one create request and adds environment, workloadType and the weekday schedule; the box keeps its environment and IS that workload', async () => {
    mount();
    await userEvent.click(screen.getByRole('button', { name: /^Test \/ Staging/ }));
    await createDevBox('staging-ide');
    expect(posts()).toHaveLength(1);
    expect(posts()[0]).toMatchObject({
      name: 'staging-ide', size: 'Standard_D2as_v5', dataDiskGb: 128, priority: 'spot', provisionMode: 'mock',
      environment: 'staging', workloadType: 'interactive',
      schedule: { enabled: true, openUk: '08:00', closeUk: '20:00', days: [1, 2, 3, 4, 5] },
    });
    const box = boxes().find((b) => b.name === 'staging-ide')!;
    expect(box.environment).toBe('staging');
    // the workload type took effect as the box's M9 workload: a NEW box starts on serving (the server's default), so
    // interactive ("Dev box") can only be the create's doing
    expect(box.workload).toBe('interactive');
    expect((handle('GET', `/mt/idle/vms/${box.id}`, undefined).body as { workload: string }).workload).toBe('interactive');
    expect(screen.queryByText('Workload type not set')).toBeNull(); // applied → nothing to warn about
  });

  it('a box created but whose workload type could not be set says so in a yellow note (stubbed response: the server answered workloadNotApplied)', async () => {
    mount();
    const real = api.mt.vms.create;
    vi.spyOn(api.mt.vms, 'create').mockImplementation(async (input) => ({
      ...(await real(input)), workloadNotApplied: { requested: 'interactive' as const, reason: 'the workload type could not be saved' },
    }));
    await createDevBox('ide-unset');
    expect(screen.getByText('Workload type not set')).toBeInTheDocument();
    expect(screen.getByText(/The machine was created, but its workload type \(Dev box\) could not be set — set it on\s+the machine’s page under Schedule and sleep → Workload type\./)).toBeInTheDocument();
  });

  it('UI-F-005: a dev box created with "Sleep after 30 min idle" sends idle 30, the summary shows it, and the box has that idle policy from birth', async () => {
    mount();
    await createDevBox('ide-idle30', async () => {
      expect(within(screen.getByRole('group', { name: 'When it is idle' })).getByLabelText('Sleep after 30 min idle')).toBeEnabled();
      await chip('When it is idle', 'Sleep after 30 min idle');
      expect(within(screen.getByText('Summary').parentElement!).getByText('Sleep after 30 min idle')).toBeInTheDocument();
    });
    expect(posts()[0]).toMatchObject({ workloadType: 'interactive', idle: 30 });
    const box = boxes().find((b) => b.name === 'ide-idle30')!;
    expect((handle('GET', `/mt/idle/vms/${box.id}`, undefined).body as { policy: { source: string; enabled: boolean; idleThresholdMin: number } }).policy)
      .toMatchObject({ source: 'vm', enabled: true, idleThresholdMin: 30 });
    expect(screen.queryByText('Idle setting not applied')).toBeNull(); // applied → nothing to warn about
  });

  it('UI-F-005: the default idle choice is "Organisation default" — the request carries no idle field and the box keeps the org default', async () => {
    mount();
    await createDevBox('ide-orgidle', async () => {
      expect(within(screen.getByRole('group', { name: 'When it is idle' })).getByLabelText('Organisation default')).toBeChecked();
    });
    expect(posts()[0]).not.toHaveProperty('idle');
    const box = boxes().find((b) => b.name === 'ide-orgidle')!;
    expect((handle('GET', `/mt/idle/vms/${box.id}`, undefined).body as { policy: { source: string } }).policy.source).toBe('org-default');
  });

  it('UI-F-008: with one verified domain on the account the wizard shows "Wakes at <name>.<domain>", sends address.domainId, and the box is mapped', async () => {
    mount();
    await createDevBox('wake-one', async () => {
      // acme.dev is verified and bound to acme-prod (ac1, the default account); the name is typed after this step, so a placeholder
      expect(await screen.findByText(/^Wakes at/)).toBeInTheDocument();
      expect(within(screen.getByText('Summary').parentElement!).getByText('<name>.acme.dev')).toBeInTheDocument();
    });
    expect(posts()[0]).toMatchObject({ name: 'wake-one', address: { domainId: 'd1' } });
    expect(screen.getByText('wake-one.acme.dev')).toBeInTheDocument(); // the result screen's wake address
    expect(screen.queryByText('Wake address not set')).toBeNull();
    const box = boxes().find((b) => b.name === 'wake-one') as { azureId?: string } | undefined;
    const acme = (handle('GET', '/v1/mt/domains', undefined).body as Array<{ id: string; boxes: Array<{ host: string; boxAzureId: string }> }>).find((d) => d.id === 'd1')!;
    expect(acme.boxes).toContainEqual(expect.objectContaining({ host: 'wake-one.acme.dev', boxAzureId: box?.azureId }));
  });

  it('UI-F-008: with no verified domain on the account the wizard says so and the request carries no address', async () => {
    vi.spyOn(api.mt, 'domains').mockResolvedValue([]);
    mount();
    await createDevBox('wake-none', async () => {
      expect(await screen.findByText('No verified domain on this account — this machine gets no wake address. Add and verify a domain on the Domains screen.')).toBeInTheDocument();
    });
    expect(posts()[0]).not.toHaveProperty('address');
  });

  it('"Choose a size directly" opens the full form unchanged, and "Back to guided setup" returns with the answers kept', async () => {
    mount();
    await userEvent.click(screen.getByRole('button', { name: /^CI \/ build/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Choose a size directly' }));
    expect(screen.getByRole('button', { name: /^create box$/i })).toBeInTheDocument();
    expect(screen.queryByRole('navigation', { name: 'Wizard steps' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: '← Back to guided setup' }));
    expect(screen.getByRole('button', { name: /^CI \/ build/ })).toHaveAttribute('aria-pressed', 'true');
  });

  it('a create from the full form sends neither environment nor workloadType (the request is unchanged there)', async () => {
    mount();
    await userEvent.click(screen.getByRole('button', { name: 'Choose a size directly' }));
    await userEvent.type(await screen.findByLabelText(/box name/i), 'plain-form');
    await userEvent.click(screen.getByLabelText(/ssh public key/i));
    await userEvent.paste(KEY);
    const cidr = screen.getByLabelText(/ssh allowed from/i);
    if (!(cidr as HTMLInputElement).value) await userEvent.type(cidr, '203.0.113.7/32');
    await waitFor(() => expect(screen.getByRole('button', { name: /^create box$/i })).toBeEnabled());
    await userEvent.click(screen.getByRole('button', { name: /^create box$/i }));
    await screen.findByText(/Create another/);
    expect(posts()[0]).not.toHaveProperty('environment');
    expect(posts()[0]).not.toHaveProperty('workloadType');
    expect(boxes().find((b) => b.name === 'plain-form')?.workload).toBe('serving'); // the server's default for a new box (parity)
  });
});
