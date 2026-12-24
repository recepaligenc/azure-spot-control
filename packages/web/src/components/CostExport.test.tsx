import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import { Notifications, cleanNotifications } from '@mantine/notifications';

vi.mock('../api', () => ({ api: { mt: { observability: { exportCost: vi.fn() } } } }));
import { api } from '../api';
import { CostExport } from './CostExport';

const exportCost = (api.mt as unknown as { observability: { exportCost: ReturnType<typeof vi.fn> } }).observability.exportCost;
const show = (ui: React.ReactElement) => render(<MantineProvider><Notifications />{ui}</MantineProvider>);

/**
 * jsdom implements no object-URL API at all, so these have to be DEFINED before they can be spied on. Defining
 * them here rather than weakening the component is the point: the component's job is to release the URL it
 * creates, and a test that could not observe that would not be checking the thing worth checking.
 */
beforeEach(() => {
  Object.defineProperty(URL, 'createObjectURL', { value: vi.fn(() => 'blob:x'), configurable: true, writable: true });
  Object.defineProperty(URL, 'revokeObjectURL', { value: vi.fn(), configurable: true, writable: true });
});
afterEach(() => { vi.clearAllMocks(); cleanNotifications(); });

describe('CostExport — the audited cost egress, finally reachable (D13 group D)', () => {
  it('downloads what the server sent, with the server’s own row count', async () => {
    exportCost.mockResolvedValue({ body: 'a,b\n1,2\n', contentType: 'text/csv', rowCount: 2 });
    const createURL = URL.createObjectURL as unknown as ReturnType<typeof vi.fn>;
    const revoke = URL.revokeObjectURL as unknown as ReturnType<typeof vi.fn>;
    show(<CostExport role="finops" />);
    await userEvent.click(screen.getByRole('button', { name: /Download CSV/ }));
    expect(exportCost).toHaveBeenCalledWith('csv');
    expect(await screen.findByText('2 rows downloaded.')).toBeInTheDocument();
    // The object URL must be released — a leaked one keeps the whole export alive for the page's lifetime.
    expect(createURL).toHaveBeenCalledTimes(1);
    expect(revoke).toHaveBeenCalledWith('blob:x');
  });

  it('does not invent a count when the server did not state one', async () => {
    exportCost.mockResolvedValue({ body: '{}', contentType: 'application/json', rowCount: null });
    show(<CostExport role="admin" />);
    await userEvent.click(screen.getByRole('button', { name: /Download JSON/ }));
    expect(await screen.findByText('The file has been downloaded.')).toBeInTheDocument();
    expect(screen.queryByText(/0 rows/)).not.toBeInTheDocument(); // "unstated" is not "empty"
  });

  it('shows the SERVER’s reason when it refuses — a refused range reads differently from a missing role', async () => {
    exportCost.mockRejectedValue(new Error('cost export is month-to-date only — the requested range is not the current MTD window'));
    show(<CostExport role="auditor" />);
    await userEvent.click(screen.getByRole('button', { name: /Download CSV/ }));
    expect(await screen.findByText(/month-to-date only/)).toBeInTheDocument();
  });

  it('a role without money access gets a DISABLED control naming the role it needs, never a dead button', async () => {
    show(<CostExport role="operator" />);
    expect(screen.getByRole('button', { name: /Download CSV/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Download JSON/ })).toBeDisabled();
    expect(screen.getByText(/needs the Admin, FinOps or Auditor role/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /Download CSV/ }));
    expect(exportCost).not.toHaveBeenCalled(); // no request the server would only refuse
  });

  it('each money-viewing role can export — the set matches the server’s @OrgRoles', async () => {
    for (const role of ['admin', 'finops', 'auditor'] as const) {
      const { unmount } = show(<CostExport role={role} />);
      expect(screen.getByRole('button', { name: /Download CSV/ })).not.toBeDisabled();
      unmount();
    }
  });

  it('states the window it will export, rather than offering a range the server would refuse', () => {
    show(<CostExport role="admin" />);
    expect(screen.getByText(/This month so far/)).toBeInTheDocument();
    expect(screen.getByText(/month-to-date, so any other range would carry the wrong dates/)).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument(); // no date picker that mostly errors
  });

  it('both buttons are held while one export is running', async () => {
    let resolve!: (v: unknown) => void;
    exportCost.mockReturnValue(new Promise((r) => { resolve = r; }));
    show(<CostExport role="admin" />);
    await userEvent.click(screen.getByRole('button', { name: /Download CSV/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: /Download JSON/ })).toBeDisabled());
    resolve({ body: '', contentType: 'text/csv', rowCount: 0 });
  });
});
