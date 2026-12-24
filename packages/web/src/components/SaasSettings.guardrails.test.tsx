/**
 * B5 — the spend guardrails are reachable from the UI.
 *
 * They ALREADY enforced server-side with safe defaults; what was missing is that an operator could not see or
 * change them. Money controls the owner cannot see are the ones they assume are absent — and the two states that
 * matter most are the ones a number box renders badly: `null` ("no cap") is NOT `0` ("refuse everything").
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import { SaasSettings } from './SaasSettings';
import { api } from '../api';

vi.mock('../api', () => ({ api: { mt: { settings: vi.fn(), updateSettings: vi.fn() } } }));

const BASE = {
  idleDev: true, idleServing: false, defaultSchedule: 'Mon–Fri', defaultAccess: 'public',
  resourceCap: 50, retentionDays: 90, theme: 'light', scheduleTzDefault: 'Europe/London',
};
const mount = (over: Record<string, unknown>) => {
  (api.mt.settings as ReturnType<typeof vi.fn>).mockResolvedValue({ ...BASE, ...over });
  return render(<MantineProvider><SaasSettings role="admin" /></MantineProvider>);
};

describe('spend guardrails in Settings', () => {
  it('shows the configured values rather than hiding them in code', async () => {
    mount({ onDemandConfirmThresholdUsd: 150, onDemandMonthlyCapUsd: 900 });
    expect(await screen.findByText('$150')).toBeInTheDocument();
    expect(screen.getByText('$900')).toBeInTheDocument();
  });

  it('renders NULL as "no cap" / "no prompt" — never as $0, which would mean refusing everything', async () => {
    mount({ onDemandConfirmThresholdUsd: null, onDemandMonthlyCapUsd: null });
    await waitFor(() => expect(screen.getByText('no cap')).toBeInTheDocument());
    expect(screen.getByText('no prompt')).toBeInTheDocument();
    expect(screen.queryByText('$0')).toBeNull();
  });

  it('distinguishes a real ZERO from an absent value — $0 is a legitimate, different setting', async () => {
    mount({ onDemandConfirmThresholdUsd: 0, onDemandMonthlyCapUsd: null });
    expect(await screen.findByText('$0')).toBeInTheDocument(); // confirm on ANY spend
    expect(screen.getByText('no cap')).toBeInTheDocument();
  });
});
