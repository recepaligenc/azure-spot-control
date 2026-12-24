import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';

vi.mock('../api', () => ({ api: { mt: { cost: { vmSizes: vi.fn(), sizes: vi.fn() } } } }));
import { api } from '../api';
import { SizeExplorer } from './SizeExplorer';
import type { LiveVmSizeV1 } from '../api';

const vmSizes = api.mt.cost.vmSizes as unknown as ReturnType<typeof vi.fn>;
const sizePrices = api.mt.cost.sizes as unknown as ReturnType<typeof vi.fn>;
const price = (size: string, spotHourly: number | null, onDemandHourly: number | null) =>
  ({ size, region: 'eastus', currency: 'USD', spotHourly, onDemandHourly, onDemandMonthly247: onDemandHourly == null ? null : Math.round(onDemandHourly * 730), basis: 'payg-list-compute-only' as const });
const PRICES = {
  v: 1 as const, region: 'eastus', disclosure: 'PAYG list, compute-only.',
  sizes: [
    price('Standard_D2as_v5', 0.019, 0.096),
    price('Standard_F4s_v2', 0.04, 0.17),
    price('Standard_B2s', null, 0.041), // non-spot → no spot rate
    // Standard_NC4as_T4_v3 intentionally OMITTED → its price is unknown ("—")
  ],
};
// Drive the design-B multi-key SortBuilder: turn OFF group-by (flat list), set sort key 1's field + direction.
const pickSort = async (fieldLabel: string, dir: 'asc' | 'desc') => {
  const g = screen.getByRole('switch', { name: /group by purpose/i }) as HTMLInputElement;
  if (g.checked) await userEvent.click(g);
  await userEvent.click(screen.getByRole('textbox', { name: 'Sort key 1 field' }));
  await userEvent.click(await screen.findByRole('option', { name: fieldLabel }));
  await userEvent.click(screen.getByText(dir === 'asc' ? '↑ Asc' : '↓ Desc'));
};
const orderedNames = () => screen.getAllByRole('button', { name: /^Choose Standard/ }).map((b) => b.getAttribute('aria-label')!.replace('Choose ', ''));
const sz = (name: string, over: Partial<LiveVmSizeV1> = {}): LiveVmSizeV1 =>
  ({ name, category: 'general-purpose', vCpus: 2, ramGiB: 8, gpus: 0, maxDataDisks: 4, spotCapable: true, restricted: false, ...over });

const CATALOG = {
  v: 1 as const, region: 'eastus', source: 'azure-live' as const, fetchedAt: new Date().toISOString(), note: '',
  sizes: [
    sz('Standard_D2as_v5'),
    sz('Standard_F4s_v2', { category: 'compute-optimized', vCpus: 4, ramGiB: 8 }),
    sz('Standard_NC4as_T4_v3', { category: 'gpu', vCpus: 4, ramGiB: 28, gpus: 1 }),
    sz('Standard_B2s', { spotCapable: false }),
    sz('Standard_NV12ads_A10_v5', { category: 'gpu', vCpus: 12, ramGiB: 110, gpus: 1, restricted: true }),
  ],
};

const render1 = (props: Partial<Parameters<typeof SizeExplorer>[0]> = {}) =>
  render(<MantineProvider><SizeExplorer opened accountId="a1" region="eastus" current="Standard_D2as_v5" onSelect={props.onSelect ?? vi.fn()} onClose={props.onClose ?? vi.fn()} /></MantineProvider>);

afterEach(() => vi.clearAllMocks());

describe('SizeExplorer (M16 live catalog)', () => {
  it('loads the catalog (flat by default) + toggling "Group by purpose" partitions into purpose sub-headings', async () => {
    vmSizes.mockResolvedValue(CATALOG);
    render1();
    await screen.findByRole('button', { name: 'Choose Standard_D2as_v5' });
    expect(screen.getAllByText('GPU ×1').length).toBeGreaterThan(0);
    // default is FLAT (best-value first, §4.10) — no purpose headings until the user groups
    expect(screen.queryByText(/Balanced CPU\/memory/i)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('switch', { name: /group by purpose/i }));
    expect(screen.getByText(/Balanced CPU\/memory/i)).toBeInTheDocument();
    expect(screen.getByText(/GPU-accelerated/i)).toBeInTheDocument();
  });

  it('DEFAULT best-value: the flat list leads with the cheapest $/vCPU known-price size, badged BEST VALUE (§4.10)', async () => {
    vmSizes.mockResolvedValue(CATALOG);
    sizePrices.mockResolvedValue(PRICES); // D2as spot 0.019/2=0.0095 · F4s 0.04/4=0.010 · NC4as unknown · B2s no-spot
    render1();
    await screen.findByRole('button', { name: 'Choose Standard_D2as_v5' });
    const names = orderedNames();
    expect(names[0]).toBe('Standard_D2as_v5'); // best $/vCPU (0.0095) is the top row — zero actions to the value pick
    const top = screen.getByRole('button', { name: 'Choose Standard_D2as_v5' });
    expect(within(top).getByText('BEST VALUE')).toBeInTheDocument();
    // an unknown-price row is NEVER the best-value badge holder
    expect(within(screen.getByRole('button', { name: 'Choose Standard_NC4as_T4_v3' })).queryByText('BEST VALUE')).not.toBeInTheDocument();
  });

  it('search filters by name', async () => {
    vmSizes.mockResolvedValue(CATALOG);
    render1();
    await screen.findByRole('button', { name: 'Choose Standard_D2as_v5' });
    await userEvent.type(screen.getByLabelText('Search sizes'), 'NC');
    expect(screen.getByRole('button', { name: 'Choose Standard_NC4as_T4_v3' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Choose Standard_D2as_v5' })).not.toBeInTheDocument();
  });

  it('the GPU filter keeps only GPU sizes', async () => {
    vmSizes.mockResolvedValue(CATALOG);
    render1();
    await screen.findByRole('button', { name: 'Choose Standard_D2as_v5' });
    await userEvent.click(screen.getByLabelText('GPU'));
    expect(screen.getByRole('button', { name: 'Choose Standard_NC4as_T4_v3' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Choose Standard_F4s_v2' })).not.toBeInTheDocument();
  });

  it('the Spot-capable filter drops on-demand-only sizes', async () => {
    vmSizes.mockResolvedValue(CATALOG);
    render1();
    await screen.findByRole('button', { name: 'Choose Standard_D2as_v5' });
    await userEvent.click(screen.getByLabelText('Spot-capable'));
    expect(screen.queryByRole('button', { name: 'Choose Standard_B2s' })).not.toBeInTheDocument();
  });

  it('restricted sizes are HIDDEN by default (Available only); turning it off shows them, disabled', async () => {
    vmSizes.mockResolvedValue(CATALOG);
    render1();
    await screen.findByRole('button', { name: 'Choose Standard_NC4as_T4_v3' });
    // default: the restricted NV size is not listed
    expect(screen.queryByRole('button', { name: 'Choose Standard_NV12ads_A10_v5' })).not.toBeInTheDocument();
    // turn OFF "Available only" → it appears, disabled, with a restricted badge
    await userEvent.click(screen.getByLabelText('Available only'));
    const restricted = screen.getByRole('button', { name: 'Choose Standard_NV12ads_A10_v5' });
    expect(restricted).toBeDisabled();
    expect(within(restricted).getByText('restricted')).toBeInTheDocument();
  });

  it('follows the form Region (no in-panel selector): a changed region prop re-fetches the catalog for that region', async () => {
    vmSizes.mockResolvedValue(CATALOG);
    const props = { accountId: 'a1', current: 'Standard_D2as_v5', onSelect: vi.fn(), onClose: vi.fn() };
    const { rerender } = render(<MantineProvider><SizeExplorer opened region="eastus" {...props} /></MantineProvider>);
    await screen.findByRole('button', { name: 'Choose Standard_D2as_v5' });
    expect(vmSizes).toHaveBeenCalledWith('a1', 'eastus');
    // there is no Region control inside the panel any more — the create form above owns it
    expect(screen.queryByRole('textbox', { name: 'Region' })).not.toBeInTheDocument();
    rerender(<MantineProvider><SizeExplorer opened region="westeurope" {...props} /></MantineProvider>);
    await waitFor(() => expect(vmSizes).toHaveBeenCalledWith('a1', 'westeurope'));
  });

  it('choosing a size + Select calls onSelect with the live size AND the chosen region', async () => {
    vmSizes.mockResolvedValue(CATALOG);
    const onSelect = vi.fn();
    render1({ onSelect });
    await screen.findByRole('button', { name: 'Choose Standard_F4s_v2' });
    await userEvent.click(screen.getByRole('button', { name: 'Choose Standard_F4s_v2' }));
    await userEvent.click(screen.getByRole('button', { name: 'Select' }));
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ name: 'Standard_F4s_v2', category: 'compute-optimized' }), 'eastus');
  });

  it('a GPU-family size with an UNKNOWN gpu count still shows GPU + passes the GPU filter (codex M16)', async () => {
    vmSizes.mockResolvedValue({ ...CATALOG, sizes: [sz('Standard_ND_NEW_v6', { category: 'gpu', gpus: null })] });
    render1();
    const row = await screen.findByRole('button', { name: 'Choose Standard_ND_NEW_v6' });
    expect(within(row).getByText('GPU')).toBeInTheDocument(); // badge with no ×count, scoped to the row
    await userEvent.click(screen.getByLabelText('GPU')); // GPU filter keeps it (category is gpu even if count unknown)
    expect(screen.getByRole('button', { name: 'Choose Standard_ND_NEW_v6' })).toBeInTheDocument();
  });

  it('Select is DISABLED when the current size is restricted (hidden) — a restricted pick can’t sneak through (codex)', async () => {
    vmSizes.mockResolvedValue(CATALOG);
    render(<MantineProvider><SizeExplorer opened accountId="a1" region="eastus" current="Standard_NV12ads_A10_v5" onSelect={vi.fn()} onClose={vi.fn()} /></MantineProvider>);
    await screen.findByRole('button', { name: 'Choose Standard_NC4as_T4_v3' }); // list loaded; the restricted current is hidden
    expect(screen.getByRole('button', { name: 'Select' })).toBeDisabled();
  });

  it('is an inline panel: collapsed (opened=false) it does NOT fetch the catalog (lazy) nor expose the list', async () => {
    vmSizes.mockResolvedValue(CATALOG);
    render(<MantineProvider><SizeExplorer opened={false} accountId="a1" region="eastus" current="Standard_D2as_v5" onSelect={vi.fn()} onClose={vi.fn()} /></MantineProvider>);
    expect(vmSizes).not.toHaveBeenCalled();
    expect(screen.queryByRole('group', { name: /Choose a size/ })).not.toBeInTheDocument();
  });

  it('the ✕ close control collapses the panel (calls onClose)', async () => {
    vmSizes.mockResolvedValue(CATALOG);
    const onClose = vi.fn();
    render1({ onClose });
    await screen.findByRole('button', { name: 'Choose Standard_D2as_v5' });
    await userEvent.click(screen.getByRole('button', { name: 'Close size chooser' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('a non-live source shows an honest banner (fallback / cache)', async () => {
    vmSizes.mockResolvedValue({ ...CATALOG, source: 'static-fallback', note: 'Live Azure sizes are unavailable here — showing a built-in subset.' });
    render1();
    expect(await screen.findByText(/showing a built-in subset/i)).toBeInTheDocument();
  });

  it('each row shows its SPOT + ON-DEMAND price from the bulk map; a size with no price shows — (never $0)', async () => {
    vmSizes.mockResolvedValue(CATALOG);
    sizePrices.mockResolvedValue(PRICES);
    render1();
    const d2 = await screen.findByRole('button', { name: 'Choose Standard_D2as_v5' });
    expect(within(d2).getByText(/\$0\.019/)).toBeInTheDocument(); // spot headline (cost-forward)
    expect(within(d2).getByText(/on-demand \$0\.096/)).toBeInTheDocument();
    expect(within(d2).getByText(/save 80%/)).toBeInTheDocument(); // savings surfaced as a badge
    // Standard_NC4as_T4_v3 has no bulk price → the headline is —, never a fabricated $ figure
    const nc = screen.getByRole('button', { name: 'Choose Standard_NC4as_T4_v3' });
    expect(within(nc).queryByText(/\$/)).not.toBeInTheDocument();
    expect(within(nc).getByText(/^—/)).toBeInTheDocument();
    // a non-spot size leads with the ON-DEMAND rate (never a spot rate)
    const b2 = screen.getByRole('button', { name: 'Choose Standard_B2s' });
    expect(within(b2).getByText(/\$0\.041/)).toBeInTheDocument();
    expect(within(b2).queryByText(/\/hr spot/)).not.toBeInTheDocument(); // no spot headline for a non-spot size
  });

  it('price is BEST-EFFORT: if the bulk price call fails the list still renders (rows show —)', async () => {
    vmSizes.mockResolvedValue(CATALOG);
    sizePrices.mockRejectedValue(new Error('price down'));
    render1();
    const d2 = await screen.findByRole('button', { name: 'Choose Standard_D2as_v5' });
    expect(within(d2).getByText(/^—/)).toBeInTheDocument(); // headline —, never a fabricated $
    expect(within(d2).queryByText(/\$/)).not.toBeInTheDocument();
  });

  it('sort by vCPU ↓ flattens the groups and orders bigger-first', async () => {
    vmSizes.mockResolvedValue(CATALOG);
    sizePrices.mockResolvedValue(PRICES);
    render1();
    await screen.findByRole('button', { name: 'Choose Standard_D2as_v5' });
    await pickSort('vCPU', 'desc');
    const names = orderedNames();
    expect(names.indexOf('Standard_F4s_v2')).toBeLessThan(names.indexOf('Standard_D2as_v5')); // 4 vCPU before 2 vCPU
    expect(names.indexOf('Standard_NC4as_T4_v3')).toBeLessThan(names.indexOf('Standard_B2s'));
  });

  it('sort by On-demand ↑ orders cheapest first and puts an unknown price LAST', async () => {
    vmSizes.mockResolvedValue(CATALOG);
    sizePrices.mockResolvedValue(PRICES);
    render1();
    await screen.findByRole('button', { name: 'Choose Standard_D2as_v5' });
    await pickSort('on-demand $/hr', 'asc');
    const names = orderedNames();
    expect(names[0]).toBe('Standard_B2s'); // 0.041 cheapest
    expect(names.indexOf('Standard_D2as_v5')).toBeLessThan(names.indexOf('Standard_F4s_v2')); // 0.096 < 0.17
    expect(names[names.length - 1]).toBe('Standard_NC4as_T4_v3'); // unknown price sorts last
  });

  it('sort by GPU ↓ puts GPU sizes first', async () => {
    vmSizes.mockResolvedValue(CATALOG);
    sizePrices.mockResolvedValue(PRICES);
    render1();
    await screen.findByRole('button', { name: 'Choose Standard_D2as_v5' });
    await pickSort('GPU count', 'desc');
    expect(orderedNames()[0]).toBe('Standard_NC4as_T4_v3'); // the only GPU size ranks first
  });
});
