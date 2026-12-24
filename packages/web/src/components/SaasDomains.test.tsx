import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import type { MtDomainV1 } from '@spot/contracts';

vi.mock('../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api')>()),
  api: { mt: { domains: vi.fn() } },
}));
import { api } from '../api';
import { SaasDomains } from './SaasDomains';

const dns = { wildcardRecord: 'pending', recordType: 'ALIAS', target: 'activator.spot-gatekeeper.net' } as const;

describe('SaasDomains — the real GET /mt/domains shape (UI-F-014)', () => {
  it('renders a domain whose tls is an object, with its ownership and TLS status words', async () => {
    // Exactly what the server's toView returns: `tls` is { status }, never a string — the shape that used to crash the screen.
    const rows: MtDomainV1[] = [
      { id: 'd1', domain: 'acme.dev', accountId: 'ac1', ownership: 'verified', apexKind: 'apex', dns, tls: { status: 'none' }, reverifyMode: 'automated', binding: 'ac1', boxes: [] },
      { id: 'd3', domain: 'old-acme.dev', accountId: 'ac1', ownership: 'unverified', apexKind: 'apex', dns, tls: { status: 'renewing' }, reverifyMode: 'automated', binding: null, boxes: [] },
    ];
    vi.mocked(api.mt.domains).mockResolvedValue(rows);
    render(<MantineProvider><SaasDomains /></MantineProvider>);

    expect(await screen.findByText('acme.dev')).toBeInTheDocument();
    expect(screen.getByText('verified')).toBeInTheDocument();
    expect(screen.getByText('unverified')).toBeInTheDocument();
    expect(screen.getByText('not issued')).toBeInTheDocument(); // tls.status 'none'
    expect(screen.getByText('renewing')).toBeInTheDocument();
    // UI-F-015: adding a domain is built now, so the "not built yet" note is gone; the static Example shows only with no rows
    expect(screen.queryByText('Adding a domain from the app is not built yet.')).toBeNull();
    expect(screen.queryByText('Example')).toBeNull();
  });
});
