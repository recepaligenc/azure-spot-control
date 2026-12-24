import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('../api', () => ({
  api: { mt: { accounts: { resourceGroups: vi.fn(), update: vi.fn() } } },
}));
import { api } from '../api';
import { ManagedResourceGroups } from './ManagedResourceGroups';

const resourceGroups = api.mt.accounts.resourceGroups as unknown as ReturnType<typeof vi.fn>;
const update = api.mt.accounts.update as unknown as ReturnType<typeof vi.fn>;

function renderIt(props: Partial<Parameters<typeof ManagedResourceGroups>[0]> = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MantineProvider>
        <ManagedResourceGroups accountId="ac3" {...props} />
      </MantineProvider>
    </QueryClientProvider>,
  );
}

const RGS = { resourceGroups: [{ resourceGroup: 'rg-spot', boxCount: 3 }, { resourceGroup: 'rg-dev', boxCount: 1 }], reason: null };

afterEach(() => vi.clearAllMocks());

describe('ManagedResourceGroups (GAP-CONN A3 — a real scope EDITOR, not a dead picker)', () => {
  it('shows the current scope and a DISABLED save until something changes', async () => {
    resourceGroups.mockResolvedValue(RGS);
    renderIt({ currentScopeRg: 'rg-spot' });
    expect(await screen.findByText(/Current scope:/)).toBeInTheDocument();
    expect(screen.getByText(/resource group “rg-spot”/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save scope' })).toBeDisabled();
  });

  it('picking a different RG enables save and PATCHes { scopeRg } via the account update endpoint', async () => {
    resourceGroups.mockResolvedValue(RGS);
    update.mockResolvedValue({});
    renderIt({ currentScopeRg: 'rg-spot' });
    await userEvent.click(await screen.findByRole('textbox', { name: 'Managed resource group scope' }));
    await userEvent.click(await screen.findByRole('option', { name: /rg-dev/ }));
    const save = screen.getByRole('button', { name: 'Save scope' });
    expect(save).toBeEnabled();
    await userEvent.click(save);
    await waitFor(() => expect(update).toHaveBeenCalledWith('ac3', { scopeRg: 'rg-dev' }));
  });

  it('the explicit "whole subscription" option clears the scope (PATCH null — never an implicit default)', async () => {
    resourceGroups.mockResolvedValue(RGS);
    update.mockResolvedValue({});
    renderIt({ currentScopeRg: 'rg-spot' });
    await userEvent.click(await screen.findByRole('textbox', { name: 'Managed resource group scope' }));
    await userEvent.click(await screen.findByRole('option', { name: /Whole subscription/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Save scope' }));
    await waitFor(() => expect(update).toHaveBeenCalledWith('ac3', { scopeRg: null }));
  });

  it('after a save it tells the operator ROLE verification was reset while cost evidence is unaffected, and fires onSaved', async () => {
    resourceGroups.mockResolvedValue(RGS);
    update.mockResolvedValue({});
    const onSaved = vi.fn();
    renderIt({ currentScopeRg: null, onSaved });
    await userEvent.click(await screen.findByRole('textbox', { name: 'Managed resource group scope' }));
    await userEvent.click(await screen.findByRole('option', { name: /rg-spot/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Save scope' }));
    expect(await screen.findByText('Scope saved')).toBeInTheDocument();
    expect(screen.getByText(/Role verification was reset/)).toBeInTheDocument();
    expect(screen.getByText(/Billed-cost evidence is unaffected/)).toBeInTheDocument();
    expect(onSaved).toHaveBeenCalledWith('rg-spot', expect.anything()); // nb-1: the server's updated row rides along
  });

  it('a failed save surfaces the error (no silent swallow) and does not claim success', async () => {
    resourceGroups.mockResolvedValue(RGS);
    update.mockRejectedValue(new Error('scopeRg must be a valid Azure resource-group name'));
    renderIt({ currentScopeRg: null });
    await userEvent.click(await screen.findByRole('textbox', { name: 'Managed resource group scope' }));
    await userEvent.click(await screen.findByRole('option', { name: /rg-dev/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Save scope' }));
    expect(await screen.findByText(/valid Azure resource-group name/)).toBeInTheDocument();
    expect(screen.queryByText('Scope saved')).not.toBeInTheDocument();
  });

  it('a forbidden/unavailable reason still renders the honest "grant the role first" state (no editor)', async () => {
    resourceGroups.mockResolvedValue({ resourceGroups: [], reason: 'The account lacks permission for this operation' });
    renderIt({ currentScopeRg: null });
    expect(await screen.findByText("Can't list resource groups yet")).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save scope' })).not.toBeInTheDocument();
  });

  it('a stored scope that holds no boxes stays selectable (labelled "current scope") so saving back is possible', async () => {
    resourceGroups.mockResolvedValue(RGS);
    renderIt({ currentScopeRg: 'rg-legacy' });
    await userEvent.click(await screen.findByRole('textbox', { name: 'Managed resource group scope' }));
    expect(await screen.findByRole('option', { name: /rg-legacy\s+\(current scope\)/ })).toBeInTheDocument();
  });
});
