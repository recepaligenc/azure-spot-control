import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';

vi.mock('../api', () => ({ api: { mt: { vms: { placement: vi.fn() }, cost: { sizePrice: vi.fn() }, eviction: vi.fn() } } }));
import { api } from '../api';
import { PlacementHint } from './PlacementHint';
import * as PlacementModule from './PlacementHint';
import { EXPRESS_NEW_CONNECTION_TEXT } from './ExpressAccountMarks';
import type { MtAccountExpressStatusV1 } from '@idlezero/contracts';
import type { MtAccount } from '../api';

const placement = (api.mt.vms as unknown as { placement: ReturnType<typeof vi.fn> }).placement;
// `??` would turn an EXPLICIT null back into the default — which is exactly the case the no-account test is
// about, and it made that test pass against a component that had never been given a null. `in` distinguishes
// "not provided" from "provided as null".
const show = (p: { accountId?: string | null; size?: string; region?: string } = {}) =>
  render(
    <MantineProvider>
      <PlacementHint
        accountId={'accountId' in p ? (p.accountId as string | null) : 'a1'}
        size={p.size ?? 'Standard_F8s_v2'}
        region={p.region ?? 'eastus'}
        candidateRegions={['eastus', 'westeurope']}
      />
    </MantineProvider>,
  );
beforeEach(() => {
  vi.mocked(api.mt.cost.sizePrice).mockResolvedValue({ size: 'Standard_F8s_v2', region: 'westeurope', currency: 'USD', spotHourly: 0.012, onDemandHourly: 0.1, onDemandMonthly247: 73, spotCapable: true, basis: 'payg-list-compute-only' });
  vi.mocked(api.mt.eviction).mockResolvedValue({ evictions30d: 3, capacityBlockedNow: 0, quotaBlockedNow: 0, perSku: [{ sku: 'Standard_F8s_v2', region: 'westeurope', evictions: 3, advisory: 'not displayed' }] });
});
afterEach(() => vi.resetAllMocks());

const advice = (over: Partial<Record<string, unknown>> = {}) => ({
  asOf: '2026-09-19T00:00:00.000Z', size: 'Standard_F8s_v2', reason: 'ok',
  scores: [
    { region: 'westeurope', level: 'high', restricted: false, quotaAvailable: true, available: true },
    { region: 'eastus', level: 'low', restricted: false, quotaAvailable: true, available: false },
  ],
  best: 'westeurope',
  note: 'Capacity only — it says nothing about your quota, your max-price bid, or whether the size exists there. The Azure scoring API is preview.',
  ...over,
});

describe('PlacementHint — spot capacity where the choice is made (D13 group C)', () => {
  it('scores the region being chosen, and points somewhere better when there is one', async () => {
    placement.mockResolvedValue(advice());
    show({ region: 'eastus' });
    expect(await screen.findByText('Low chance of spot capacity')).toBeInTheDocument();
    expect(screen.getByText('Better capacity odds in westeurope.')).toBeInTheDocument();
  });

  /** DA8 (2026-09-22): Azure's word is only true when given, and a cached answer can be minutes old — say when. */
  it('the tooltip carries the time Azure answered', async () => {
    placement.mockResolvedValue(advice({ asOf: '2026-09-22T09:05:00.000Z' }));
    show({ region: 'eastus' });
    await userEvent.hover(await screen.findByText('Low chance of spot capacity'));
    const expected = new Date('2026-09-22T09:05:00.000Z').toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    expect(await screen.findByText(new RegExp(`Azure answered at ${expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))).toBeInTheDocument();
  });

  it('F5: an EQUALLY good region elsewhere is not "better odds" — only a strictly better one is', async () => {
    placement.mockResolvedValue(advice({ best: 'eastus', scores: [
      { region: 'eastus', level: 'high', restricted: false, quotaAvailable: true, available: true },
      { region: 'westeurope', level: 'high', restricted: false, quotaAvailable: true, available: true },
    ] }));
    show({ region: 'westeurope' });
    expect(await screen.findByText('High chance of spot capacity')).toBeInTheDocument();
    expect(screen.queryByText(/Better capacity odds/)).toBeNull();
  });

  it('does not suggest elsewhere when the chosen region IS the best', async () => {
    placement.mockResolvedValue(advice({ best: 'eastus', scores: [{ region: 'eastus', level: 'high', restricted: false, quotaAvailable: true, available: true }] }));
    show({ region: 'eastus' });
    expect(await screen.findByText('High chance of spot capacity')).toBeInTheDocument();
    expect(screen.queryByText(/Better odds/)).not.toBeInTheDocument();
  });

  it('an unscored region reads as "—", NEVER as a low score', async () => {
    placement.mockResolvedValue(advice({ scores: [{ region: 'eastus', level: null, restricted: false, quotaAvailable: null, available: false }], best: null }));
    show({ region: 'eastus' });
    // An unscored region rendered as Low would say "capacity unlikely" about something nobody measured.
    expect(await screen.findByText('— (Azure had no fresh data)')).toBeInTheDocument();
    expect(screen.queryByText(/Low chance/)).not.toBeInTheDocument();
  });

  /** DOMAIN §4 — a size the region does not offer, and a missing quota, are their OWN blocks, not a capacity word. */
  it('a size the region does not offer, and a missing quota, are said as what they are', async () => {
    placement.mockResolvedValue(advice({ scores: [{ region: 'eastus', level: null, restricted: true, quotaAvailable: null, available: false }], best: null }));
    const { unmount } = show({ region: 'eastus' });
    expect(await screen.findByText('this size is not offered to your subscription here')).toBeInTheDocument();
    unmount();
    placement.mockResolvedValue(advice({ best: 'eastus', scores: [{ region: 'eastus', level: 'high', restricted: false, quotaAvailable: false, available: true }] }));
    show({ region: 'eastus' });
    expect(await screen.findByText('High chance of spot capacity · but no quota for it')).toBeInTheDocument();
  });

  it('distinguishes "Azure would not say" from "you may not read it"', async () => {
    placement.mockResolvedValue(advice({ reason: 'forbidden', scores: [], best: null }));
    const { unmount } = show();
    expect(await screen.findByText('— (needs the Compute Recommendations Role to read it)')).toBeInTheDocument();
    unmount();
    placement.mockResolvedValue(advice({ reason: 'unavailable', scores: [], best: null }));
    show();
    expect(await screen.findByText('— (Azure did not say)')).toBeInTheDocument();
  });

  it('carries the CAPACITY-ONLY caveat with the figure (DOMAIN §4)', async () => {
    placement.mockResolvedValue(advice());
    show();
    await screen.findByText('Low chance of spot capacity');
    // The note travels with the number rather than living in a paragraph somewhere else on the page.
    expect(screen.getByText('Spot capacity here:')).toBeInTheDocument();
  });

  it('a failed request degrades to "—" and never blocks the form', async () => {
    placement.mockRejectedValue(new Error('boom'));
    show();
    expect(await screen.findByText('—')).toBeInTheDocument();
  });

  it('asks nothing until an account is chosen', () => {
    show({ accountId: null });
    expect(placement).not.toHaveBeenCalled();
    expect(screen.queryByText('Spot capacity here:')).not.toBeInTheDocument();
  });

  it('compares the OTHER candidate regions too — otherwise "better odds elsewhere" could never appear', async () => {
    // Asking about the chosen region alone makes `best` either that region or null, so the suggestion the
    // component can render would be unreachable. Caught by looking at the screen, not by a failing test.
    placement.mockResolvedValue(advice());
    render(
      <MantineProvider>
        <PlacementHint accountId="a1" size="Standard_F8s_v2" region="eastus" candidateRegions={['eastus', 'westeurope', 'uksouth']} />
      </MantineProvider>,
    );
    await screen.findByText('Low chance of spot capacity');
    expect(placement).toHaveBeenCalledWith('a1', 'Standard_F8s_v2', ['eastus', 'westeurope', 'uksouth']);
    expect(screen.getByText('Better capacity odds in westeurope.')).toBeInTheDocument();
  });

  it('never asks for more regions than the server accepts', async () => {
    placement.mockResolvedValue(advice({ size: 'S', scores: [], best: null }));
    const many = Array.from({ length: 25 }, (_, i) => `region${i}`);
    render(<MantineProvider><PlacementHint accountId="a1" size="S" region="eastus" candidateRegions={many} /></MantineProvider>);
    await screen.findByText('— (Azure did not say)');
    const asked = placement.mock.calls[0][2] as string[];
    expect(asked.length).toBeLessThanOrEqual(8); // Azure's limit, and the DTO's; asking for more would be a 400
    expect(asked[0]).toBe('eastus'); // the chosen region is always in the question
  });

  it('re-asks when the region changes — the advice is about the CURRENT choice', async () => {
    placement.mockResolvedValue(advice());
    const { rerender } = show({ region: 'eastus' });
    await screen.findByText('Low chance of spot capacity');
    rerender(<MantineProvider><PlacementHint accountId="a1" size="Standard_F8s_v2" region="westeurope" /></MantineProvider>);
    await waitFor(() => expect(placement).toHaveBeenLastCalledWith('a1', 'Standard_F8s_v2', ['westeurope']));
    await screen.findByText('High chance of spot capacity');
  });

  it('shows the suggested region price, attributed org records and explicit cross-geography context', async () => {
    placement.mockResolvedValue(advice());
    render(<MantineProvider><PlacementHint accountId="a1" size="Standard_F8s_v2" region="eastus" candidateRegions={['westeurope']} regionMetadata={[
      { name: 'eastus', displayName: 'East US', geographyGroup: 'US' }, { name: 'westeurope', displayName: 'West Europe', geographyGroup: 'Europe' },
    ]} /></MantineProvider>);
    expect(await screen.findByText('Spot list price: USD 0.012/hour.')).toBeInTheDocument();
    expect(screen.getByText('30-day eviction records: 3 for this SKU/region in your organization.')).toBeInTheDocument();
    expect(screen.getByText(/Different Azure geography: US → Europe/)).toBeInTheDocument();
    expect(api.mt.cost.sizePrice).toHaveBeenCalledExactlyOnceWith('westeurope', 'Standard_F8s_v2');
    expect(screen.getByText(/price may be cached; price timestamp unavailable/)).toBeInTheDocument();
    expect(screen.getByText(/attributed using current VM metadata/)).toHaveTextContent('not an Azure eviction rate');
    expect(screen.queryByText('not displayed')).toBeNull();
  });

  it('missing history and geography stay unknown; a price failure does not hide capacity', async () => {
    placement.mockResolvedValue(advice());
    vi.mocked(api.mt.eviction).mockResolvedValue({ evictions30d: 0, capacityBlockedNow: 0, quotaBlockedNow: 0, perSku: [] });
    vi.mocked(api.mt.cost.sizePrice).mockRejectedValue(new Error('pricing down'));
    show();
    expect(await screen.findByText('Spot list price: unavailable.')).toBeInTheDocument();
    expect(screen.getByText(/unknown — no attributed history/)).toBeInTheDocument();
    expect(screen.getByText(/Geography comparison unavailable/)).toBeInTheDocument();
    expect(screen.getByText('Better capacity odds in westeurope.')).toBeInTheDocument();
    expect(screen.queryByText(/30-day eviction records: 0/)).toBeNull();
  });

  it('a history failure leaves a valid price visible and does not become zero', async () => {
    placement.mockResolvedValue(advice());
    vi.mocked(api.mt.eviction).mockRejectedValue(new Error('history down'));
    show();
    expect(await screen.findByText('Spot list price: USD 0.012/hour.')).toBeInTheDocument();
    expect(screen.getByText('30-day eviction records: unknown — history unavailable.')).toBeInTheDocument();
  });

  it('never prices a tie, a region without quota, or a region not actually requested', async () => {
    for (const over of [
      { scores: [{ region: 'eastus', level: 'high', restricted: false, quotaAvailable: true }, { region: 'westeurope', level: 'high', restricted: false, quotaAvailable: true }] },
      { scores: [{ region: 'eastus', level: 'low', restricted: false, quotaAvailable: true }, { region: 'westeurope', level: 'high', restricted: false, quotaAvailable: false }] },
      { best: 'japaneast', scores: [{ region: 'japaneast', level: 'high', restricted: false, quotaAvailable: true }] },
    ]) {
      placement.mockResolvedValue(advice(over));
      const { unmount } = show();
      await waitFor(() => expect(screen.queryByText('checking…')).toBeNull());
      expect(screen.queryByRole('group', { name: /Suggested region context/ })).toBeNull();
      unmount();
    }
    expect(api.mt.cost.sizePrice).not.toHaveBeenCalled();
  });

  it('ignores late account history and price replies, while showing new context as soon as it resolves', async () => {
    let resolvePrice!: (v: Awaited<ReturnType<typeof api.mt.cost.sizePrice>>) => void;
    let resolveHistory!: (v: Awaited<ReturnType<typeof api.mt.eviction>>) => void;
    vi.mocked(api.mt.cost.sizePrice).mockImplementationOnce(() => new Promise((resolve) => { resolvePrice = resolve; }));
    vi.mocked(api.mt.eviction).mockImplementationOnce(() => new Promise((resolve) => { resolveHistory = resolve; }));
    placement.mockResolvedValue(advice());
    const { rerender } = show();
    await waitFor(() => expect(api.mt.cost.sizePrice).toHaveBeenCalledTimes(1));
    rerender(<MantineProvider><PlacementHint accountId="a2" size="Standard_F8s_v2" region="eastus" candidateRegions={['westeurope']} /></MantineProvider>);
    expect(screen.queryByRole('group', { name: /Suggested region context/ })).toBeNull();
    expect(await screen.findByText('Spot list price: USD 0.012/hour.')).toBeInTheDocument();
    await act(async () => {
      resolvePrice({ size: 'Standard_F8s_v2', region: 'westeurope', currency: 'USD', spotHourly: 999, onDemandHourly: 1, onDemandMonthly247: 730, spotCapable: true, basis: 'payg-list-compute-only' });
      resolveHistory({ evictions30d: 999, capacityBlockedNow: 0, quotaBlockedNow: 0, perSku: [{ sku: 'Standard_F8s_v2', region: 'westeurope', evictions: 999, advisory: '' }] });
    });
    const context = screen.getByRole('group', { name: 'Suggested region context for westeurope' });
    expect(within(context).queryByText(/999/)).toBeNull();
    expect(within(context).getByText(/30-day eviction records: 3/)).toBeInTheDocument();
  });

  it('ignores an old placement reply after a size change and reads history only once per account', async () => {
    let resolveOld!: (v: ReturnType<typeof advice>) => void;
    placement.mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; }));
    const { rerender } = show();
    placement.mockResolvedValue(advice({ size: 'Standard_D2as_v5', best: null, scores: [] }));
    rerender(<MantineProvider><PlacementHint accountId="a1" size="Standard_D2as_v5" region="eastus" candidateRegions={['westeurope']} /></MantineProvider>);
    await screen.findByText('— (Azure did not say)');
    await act(async () => { resolveOld(advice()); });
    expect(screen.queryByText(/Better capacity odds/)).toBeNull();
    expect(api.mt.cost.sizePrice).not.toHaveBeenCalled();
    expect(api.mt.eviction).toHaveBeenCalledTimes(1);
  });

  it('ignores a late price after the SKU changes even when the suggested region is unchanged', async () => {
    let resolveOld!: (v: Awaited<ReturnType<typeof api.mt.cost.sizePrice>>) => void;
    vi.mocked(api.mt.cost.sizePrice).mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; }));
    placement.mockResolvedValue(advice());
    const { rerender } = show();
    await waitFor(() => expect(api.mt.cost.sizePrice).toHaveBeenCalledTimes(1));
    placement.mockResolvedValue(advice({ size: 'Standard_D2as_v5' }));
    vi.mocked(api.mt.cost.sizePrice).mockImplementation(async (region, size) => ({ size, region, currency: 'USD', spotHourly: 0.02, onDemandHourly: 0.1, onDemandMonthly247: 73, spotCapable: true, basis: 'payg-list-compute-only' }));
    rerender(<MantineProvider><PlacementHint accountId="a1" size="Standard_D2as_v5" region="eastus" candidateRegions={['westeurope']} /></MantineProvider>);
    expect(await screen.findByText('Spot list price: USD 0.02/hour.')).toBeInTheDocument();
    await act(async () => { resolveOld({ size: 'Standard_F8s_v2', region: 'westeurope', currency: 'USD', spotHourly: 999, onDemandHourly: 1, onDemandMonthly247: 730, spotCapable: true, basis: 'payg-list-compute-only' }); });
    expect(screen.queryByText(/999/)).toBeNull();
    expect(screen.getByText('Spot list price: USD 0.02/hour.')).toBeInTheDocument();
    expect(screen.getByText(/unknown — no attributed history/)).toBeInTheDocument();
    expect(api.mt.eviction).toHaveBeenCalledTimes(1);
  });
});

describe('GRANT-1 — a refused placement score on a Microsoft sign-in (express) connection', () => {
  type State = 'older' | 'current' | 'unknown' | 'new-connection' | null;
  const showExpress = (expressPermissions: State) => render(
    <MantineProvider><PlacementHint accountId="a1" size="Standard_F8s_v2" region="eastus" candidateRegions={['eastus']} expressPermissions={expressPermissions as never}/></MantineProvider>);
  beforeEach(() => placement.mockResolvedValue(advice({ reason: 'forbidden', scores: [], best: null })));
  it('an express connection whose confirmed permissions lack the score points at the permission update', async () => {
    showExpress('older');
    expect(await screen.findByText('— This connection’s confirmed permissions do not include the spot placement score — update the permissions (an Azure administrator signs in again).')).toBeInTheDocument();
    expect(screen.queryByText(/Compute Recommendations Role|predate/)).toBeNull();
  });
  it('5W2-B4: a whole-subscription express connection is told to connect again (the accounts-screen remedy), never to re-authorize', async () => {
    showExpress('new-connection');
    expect(await screen.findByText(`— Azure refused the spot placement score. ${EXPRESS_NEW_CONNECTION_TEXT}`)).toBeInTheDocument();
    expect(screen.queryByText(/update the permissions|signs in again|Compute Recommendations Role/)).toBeNull();
  });
  it.each(['current', 'unknown'] as const)('5W2-B3: a %s express connection gets the neutral message, never a claim about old permissions', async state => {
    showExpress(state);
    expect(await screen.findByText('— Azure refused the spot placement score for this connection; check the account on the Cloud accounts screen.')).toBeInTheDocument();
    expect(screen.queryByText(/predate|do not include|Compute Recommendations Role/)).toBeNull();
  });
  it('any other connection keeps the named role', async () => {
    showExpress(null);
    expect(await screen.findByText('— (needs the Compute Recommendations Role to read it)')).toBeInTheDocument();
  });
});

describe('5W2-B3/B4 — expressPlacementState: one tri-state rule from the server summary', () => {
  const summary = (over: Partial<MtAccountExpressStatusV1>): MtAccountExpressStatusV1 => ({ installedManifestVersion: 1, currentManifestVersion: 2,
    permissionsNeedUpdate: true, updateRequiresNewConnection: false, providers: [], providerActionNeeded: false, ...over });
  it('reads older only from an explicit permissionsNeedUpdate: true, and a missing summary as unknown', () => {
    const state = (PlacementModule as unknown as { expressPlacementState?: (a: Pick<MtAccount, 'source' | 'express'>) => string | null }).expressPlacementState;
    expect(typeof state).toBe('function');
    expect(state!({ source: 'express-app', express: summary({}) })).toBe('older');
    expect(state!({ source: 'express-app', express: summary({ installedManifestVersion: 2, permissionsNeedUpdate: false }) })).toBe('current');
    expect(state!({ source: 'express-app' })).toBe('unknown');
    expect(state!({ source: 'express-app', express: summary({ updateRequiresNewConnection: true }) })).toBe('new-connection');
    expect(state!({ source: 'sp-secret' })).toBeNull();
    expect(state!({})).toBeNull();
  });
});
