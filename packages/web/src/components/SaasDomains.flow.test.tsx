import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { MtDomainV1 } from '@idlezero/contracts';
import { handle } from '@idlezero/web-mock';
import { api } from '../api';
import { renderWithMock } from '../test-utils';
import { SaasDomains } from './SaasDomains';

// UI-F-015 Part A — the Domains flow on the REAL mock handlers (the code the running prototype uses), through the real
// api.ts calls. Happy path only (global §1.22).
const mockDomains = () => handle('GET', '/v1/mt/domains', undefined).body as MtDomainV1[];

afterEach(() => vi.restoreAllMocks());

describe('SaasDomains — add, prove and remove a domain (UI-F-015)', () => {
  it('add → the DNS record shows at once → Check now: not found yet, then verified', async () => {
    const user = userEvent.setup();
    renderWithMock(<SaasDomains />);
    await screen.findByText('acme.dev');

    await user.click(screen.getByRole('button', { name: '＋ Add domain' }));
    await user.type(screen.getByRole('textbox', { name: /^Domain/ }), '  Example.DEV ');
    await user.click(screen.getByRole('textbox', { name: /^Cloud account/ }));
    await user.click(await screen.findByRole('option', { name: 'acme-prod' }));
    await user.click(screen.getByRole('button', { name: 'Add domain' }));

    // the row is added (trimmed + lower-cased) and its own record is shown without another click
    const record = await screen.findByLabelText('Your DNS record for example.dev');
    expect(within(record).getByText('_idlezero-verify.example.dev')).toBeInTheDocument();
    expect(within(record).getByText(/^idlezero-verify=/)).toBeInTheDocument();
    expect(within(record).getByText(/^Valid until .+; asking again replaces it\.$/)).toBeInTheDocument();
    expect(mockDomains().find((d) => d.domain === 'example.dev')).toMatchObject({ ownership: 'verifying', accountId: 'ac1' });

    await user.click(screen.getByRole('button', { name: 'Check now for example.dev' }));
    expect(await screen.findByText('Not found yet — DNS changes can take a while to appear')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Check now for example.dev' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Check now for example.dev' })).toBeNull());
    expect(screen.queryByLabelText('Your DNS record for example.dev')).toBeNull();
    expect(screen.getAllByText('verified')).toHaveLength(2); // acme.dev (seeded) + example.dev
    expect(mockDomains().find((d) => d.domain === 'example.dev')?.ownership).toBe('verified');
  });

  it('remove asks for the re-typed name, then the row and its wake addresses go', async () => {
    const user = userEvent.setup();
    renderWithMock(<SaasDomains />);
    await screen.findByText('acme.dev');

    await user.click(screen.getByRole('button', { name: 'Remove acme.dev' }));
    expect(await screen.findByText('The wake addresses of your machines under this domain are released too.')).toBeInTheDocument();
    const confirm = screen.getByRole('button', { name: 'Remove domain' });
    expect(confirm).toBeDisabled();
    await user.type(screen.getByRole('textbox', { name: 'Type “acme.dev” to confirm' }), 'acme.dev');
    await user.click(confirm);

    await waitFor(() => expect(screen.queryByText('acme.dev')).toBeNull());
    expect(mockDomains().map((d) => d.domain)).not.toContain('acme.dev');
    expect(mockDomains().flatMap((d) => d.boxes ?? []).map((b) => b.host)).not.toContain('spot-recovering.acme.dev');
  });

  it('says domain checks are not connected when the installation has no live DNS check', async () => {
    vi.spyOn(api.mt.domains, 'capabilities').mockResolvedValue({ liveDnsCheck: false });
    renderWithMock(<SaasDomains />);
    expect(await screen.findByText(
      "Domain checks are not connected in this installation — a domain stays 'verifying' and cannot be verified yet.",
    )).toBeInTheDocument();
  });
});
