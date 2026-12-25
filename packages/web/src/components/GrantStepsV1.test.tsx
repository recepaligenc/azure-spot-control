import { describe, expect, it, vi } from 'vitest';
import { MantineProvider } from '@mantine/core';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { GrantStepsV1, ROLE_SPECS } from './GrantStepsV1';
import { CONNECT_GRANT_ROLES } from '@idlezero/contracts';
import { handle as mockHandle } from '@idlezero/web-mock';
import { CompleteGrants } from './CompleteGrants';
import type { MtAccount } from '../api';

vi.mock('../api', () => ({
  api: { mt: { declareGrant: vi.fn().mockResolvedValue({}), clearDeclaredGrant: vi.fn() } },
}));
import { api } from '../api';

const acct = (over: Partial<MtAccount> = {}): MtAccount => ({
  id: 'a1', cloud: 'azure', name: 'box', identity: 'SP', health: 'healthy', healthDetail: 'Healthy', tier: '—',
  subscriptionId: 'sub-1', clientId: 'client-1', scopeRg: 'spot-rg',
  lastTokenOkAt: '2026-07-05T09:00:00Z', lastRoleOkAt: null, lastRoleError: null, lastRoleBoxCount: null,
  lastCostOkAt: null, lastCostError: null, lastCostErrorCategory: null,
  declaredGrants: { networkContributor: null, monitoringReader: null },
  ...over,
} as unknown as MtAccount);

const r1 = (ui: React.ReactElement) => render(<MantineProvider>{ui}</MantineProvider>);

// GATE-B pick V1 (owner 2026-07-05): one permission type per step; inline HONEST verification.
describe('GrantStepsV1 — the per-role grant machine', () => {
  it('walks VMC → CMR → NetC → MonReader; VMC is UNSKIPPABLE; each step shows only its own role command', () => {
    r1(<GrantStepsV1 account={acct()} onRecheck={vi.fn()} onDone={vi.fn()} />);
    expect(screen.getByText(/role 1 of 4/i)).toBeTruthy();
    expect(screen.getByText(/Virtual Machine Contributor/)).toBeTruthy();
    expect(screen.queryByText(/Cost Management Reader/)).toBeNull(); // ONLY this role's command
    expect(screen.getByText(/Required — the product cannot manage VMs without it/)).toBeTruthy(); // no skip on VMC
  });

  it('a PROVABLE role verifies inline: probe ok → advances; probe fail → honest RBAC-lag copy, NO advance', async () => {
    const stillBlocked = acct({ lastRoleOkAt: null, lastRoleError: 'The account lacks permission for this operation' });
    const onRecheck = vi.fn().mockResolvedValueOnce(stillBlocked).mockResolvedValue(acct({ lastRoleOkAt: '2026-07-05T09:01:00Z' }));
    r1(<GrantStepsV1 account={acct()} onRecheck={onRecheck} onDone={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /verify & next/i }));
    expect(await screen.findByText(/RBAC can lag a few minutes/)).toBeTruthy();
    expect(screen.getByText(/role 1 of 4/i)).toBeTruthy(); // did NOT advance on failure
    fireEvent.click(screen.getByRole('button', { name: /verify & next/i }));
    expect(await screen.findByText(/role 2 of 4/i)).toBeTruthy(); // advanced after the probe passed
  });

  it('a NON-provable role records the declaration (never a fabricated ✓) and advances; skip carries its consequence', async () => {
    const onDone = vi.fn();
    r1(<GrantStepsV1 account={acct()} roles={['netc', 'monreader']} onRecheck={vi.fn()} onDone={onDone} />);
    expect(screen.getByText(/live-provable/i)).toBeTruthy(); // “isn’t live-provable …” honesty note
    fireEvent.click(screen.getByRole('button', { name: /record & next/i }));
    await waitFor(() => expect(api.mt.declareGrant).toHaveBeenCalledWith('a1', 'network-contributor'));
    expect(await screen.findByText(/role 2 of 2/i)).toBeTruthy();
    // MonReader skip names ITS consequence (A5: activity-log health + event correlation)
    expect(screen.getByText(/activity-log health checks and event correlation stay unavailable/i)).toBeTruthy();
    fireEvent.click(screen.getByText(/activity-log health checks and event correlation/i));
    expect(onDone).toHaveBeenCalled(); // skip on the last role finishes the flow WITHOUT declaring
    expect(api.mt.declareGrant).not.toHaveBeenCalledWith('a1', 'monitoring-reader');
  });

  it('A5: the MonReader step is a LIVE PROBE now (probe-monitoring) — verifies via lastMonitoring markers, never a declaration', async () => {
    const onDone = vi.fn();
    const verified = acct({ lastMonitoringOkAt: '2026-07-19T10:00:00Z', lastMonitoringError: null });
    const onRecheck = vi.fn().mockResolvedValue(verified);
    r1(<GrantStepsV1 account={acct()} roles={['monreader']} onRecheck={onRecheck} onDone={onDone} />);
    fireEvent.click(screen.getByRole('button', { name: /verify & next/i })); // probe copy, not "record"
    await waitFor(() => expect(onRecheck).toHaveBeenCalled());
    expect(api.mt.declareGrant).not.toHaveBeenCalledWith('a1', 'monitoring-reader'); // never a declaration for a probeable role
    expect(onDone).toHaveBeenCalled();
  });

  it('HONEST FRESHNESS: a failed sign-in preserves old OK stamps — the step must NOT advance on that stale green (codex F1)', async () => {
    const staleOkButSignInBroken = acct({
      lastRoleOkAt: '2026-07-04T09:00:00Z', lastRoleError: null, // yesterday's OK survives by omission
      healthStatus: 'token-error', health: 'down', healthDetail: 'Sign-in fails',
    });
    const onRecheck = vi.fn().mockResolvedValue(staleOkButSignInBroken);
    r1(<GrantStepsV1 account={acct()} onRecheck={onRecheck} onDone={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /verify & next/i }));
    expect(await screen.findByText(/Sign-in is failing right now/)).toBeTruthy();
    expect(screen.getByText(/role 1 of 4/i)).toBeTruthy(); // no stale advance
  });

  it('the rail never marks a SKIP or a DECLARATION as verified ✓ (codex F2)', async () => {
    r1(<GrantStepsV1 account={acct()} roles={['cmr', 'netc', 'monreader']} onRecheck={vi.fn()} onDone={vi.fn()} />);
    fireEvent.click(screen.getByText(/billed spend will NOT be tracked/i)); // skip CMR
    expect(await screen.findByText(/role 2 of 3/i)).toBeTruthy();
    expect(screen.getByText(/— Cost Mgmt Reader/)).toBeTruthy(); // skipped = dash, not ✓
    fireEvent.click(screen.getByRole('button', { name: /record & next/i })); // declare NetC
    expect(await screen.findByText(/◐ Network Contributor/)).toBeTruthy(); // declared = half mark, not ✓
    expect(screen.queryByText(/✓ Cost Mgmt Reader/)).toBeNull();
    expect(screen.queryByText(/✓ Network Contributor/)).toBeNull();
  });

  it('NetC scope FOLLOWS the VMC choice: RG-scoped account → RG in the command; subscription-wide → subscription + narrowing hint', () => {
    const { unmount } = r1(<GrantStepsV1 account={acct()} roles={['netc']} onRecheck={vi.fn()} onDone={vi.fn()} />);
    expect(screen.getByText(/resourceGroups\/spot-rg/)).toBeTruthy();
    unmount();
    r1(<GrantStepsV1 account={acct({ scopeRg: null })} roles={['netc']} onRecheck={vi.fn()} onDone={vi.fn()} />);
    expect(screen.getByText(/enter an RG later to narrow it/i)).toBeTruthy();
  });
});

describe('CompleteGrants — Manage-side missing-only walk (D7)', () => {
  it('shows live evidence for provable roles, declared for declared ones, and Grant-now ONLY on missing rows', () => {
    r1(<CompleteGrants account={acct({ lastRoleOkAt: '2026-07-05T09:00:01Z', lastCostOkAt: '2026-07-05T09:00:02Z', declaredGrants: { networkContributor: '2026-07-05T08:00:00Z', monitoringReader: null } })} onRecheck={vi.fn()} />);
    expect(screen.getByText(/1 missing/i)).toBeTruthy();
    expect(screen.getAllByText(/verified ok/i).length).toBe(2);
    expect(screen.getByText(/granted \(declared\)/i)).toBeTruthy();
    const grantBtns = screen.getAllByRole('button', { name: /^Grant / });
    expect(grantBtns).toHaveLength(1); // only MonReader is missing
    expect(grantBtns[0].getAttribute('aria-label')).toMatch(/Monitoring Reader/);
  });

  it('Grant now opens THAT single role step (one-role-per-step flow)', () => {
    r1(<CompleteGrants account={acct({ lastRoleOkAt: '2026-07-05T09:00:01Z', lastCostOkAt: '2026-07-05T09:00:02Z', declaredGrants: { networkContributor: '2026-07-05T08:00:00Z', monitoringReader: null } })} onRecheck={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /Grant Monitoring Reader/i }));
    expect(screen.getByText(/role 1 of 1/i)).toBeTruthy();
    expect(screen.getAllByText(/Monitoring Reader/).length).toBeGreaterThan(0); // title + rail badge
    expect(screen.getByText(/activity-log read \(verify check 4\)/i)).toBeTruthy(); // A5: live-probed framing
  });
});

// CROSS-ARTIFACT CAPABILITY PARITY (global §4.0 rule, 2026-07-05 retrospective): the grant machine
// (fulfilling flow), the Permissions screen's claims, and the mock all tie to ONE canon — drift fails here.
describe('parity: grant machine + mock permissions ↔ CONNECT_GRANT_ROLES canon', () => {
  it('the V1 machine fulfills the canon exactly (keys, azure role names, provability, order)', () => {
    expect(ROLE_SPECS.map((r) => r.key)).toEqual(CONNECT_GRANT_ROLES.map((r) => r.roleKey));
    for (const canon of CONNECT_GRANT_ROLES) {
      const spec = ROLE_SPECS.find((r) => r.key === canon.roleKey)!;
      expect(spec.azureRole).toBe(canon.azureRole);
      expect(spec.proof === 'declare').toBe(!canon.provable);
    }
  });

  it('A4/B3 — the wizard\'s custom-role action list is DERIVED from the model (no hand-typed action can drift)', async () => {
    const { CUSTOM_ROLE_ACTIONS } = await import('./ConnectAccountWizard');
    const { AZURE_REQUIRED_CAPABILITIES, requiredCapability } = await import('@idlezero/contracts');
    const modelActions = new Set(AZURE_REQUIRED_CAPABILITIES.flatMap((b) => [...b.actions]));
    for (const a of CUSTOM_ROLE_ACTIONS) expect(modelActions.has(a)).toBe(true); // no orphan string (the query/action bug class)
    expect(CUSTOM_ROLE_ACTIONS).toEqual([
      ...requiredCapability('observe').actions,
      ...requiredCapability('power').actions, // incl. Resources/tags/write (Tags-API migration 2026-07-23)
      ...requiredCapability('cost-billed').actions,
    ]);
  });

  // A4 (GAP-CONN 2026-07-19): the REQUIRED-capability model and the ASSIGNED-role canon are DISTINCT concepts —
  // these tests map each to its own consumer and pin the cross-links, never pretending role-name ≡ action-set.
  it('A4 — every model bundle with a coveredByRoleKey maps to a real canon role, with consistent provability', async () => {
    const { AZURE_REQUIRED_CAPABILITIES } = await import('@idlezero/contracts');
    for (const bundle of AZURE_REQUIRED_CAPABILITIES) {
      if (bundle.coveredByRoleKey === null) continue; // tier-role / install-IaC bundles live outside the connect ladder
      const canon = CONNECT_GRANT_ROLES.find((r) => r.roleKey === bundle.coveredByRoleKey);
      expect(canon).toBeDefined();
      expect(canon!.coversBundles).toContain(bundle.key);
      // a live-probe bundle may only ride a probe-capable role; a declared-only bundle never upgrades a role to "provable"
      if (bundle.provableBy === 'live-probe') expect(canon!.provable).toBe(true);
    }
  });

  it('A4 — the grant machine\'s scope TEXT agrees with the model\'s scope LEVEL (cmr = subscription, vmc/netc follow the RG choice)', async () => {
    const { requiredCapability } = await import('@idlezero/contracts');
    const a = acct(); // scopeRg: 'spot-rg'
    const cmr = ROLE_SPECS.find((r) => r.key === 'cmr')!;
    expect(requiredCapability('cost-billed').scopeLevel).toBe('subscription');
    expect(cmr.scopeLine(a)).toMatch(/SUBSCRIPTION/);
    expect(cmr.scopeArg(a)).not.toContain('/resourceGroups/'); // an RG-scoped CMR grant would silently fail subscriptionTotal
    for (const key of ['vmc', 'netc'] as const) {
      const spec = ROLE_SPECS.find((r) => r.key === key)!;
      expect(spec.scopeArg(a)).toContain('/resourceGroups/spot-rg'); // rg-level bundles follow the Step-5 choice
    }
  });

  it("the MOCK permissions screen's connect-time claims match the canon 1:1 (mock↔real↔flow, §4.0)", () => {
    const res = mockHandle('GET', '/mt/permissions', undefined) as { status?: number; body: Array<{ requiredRole: string; requestedAt?: string | null }> };
    const rows = (res.body ?? (res as unknown as { body: never }).body) as Array<{ requiredRole: string; requestedAt?: string | null }>;
    const claiming = rows.filter((r) => r.requestedAt === 'connect-step-6');
    expect(claiming).toHaveLength(CONNECT_GRANT_ROLES.length);
    for (const canon of CONNECT_GRANT_ROLES) {
      expect(claiming.filter((r) => r.requiredRole.includes(canon.azureRole))).toHaveLength(1);
    }
  });
});
