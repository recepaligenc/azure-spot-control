import { describe, expect, it } from 'vitest';
import { MantineProvider } from '@mantine/core';
import { render, screen } from '@testing-library/react';
import { OptionalCostGrant, PortalCostStepBody, VerifyChecksPanel } from './ConnectAccountWizard';
import type { MtAccount } from '../api';

// Evidence-freshness + live check-3 semantics (owner findings, 2026-07-04):
// a verification mark may only claim the run/evidence that produced it.
const base = {
  id: 'x', cloud: 'azure', name: 'acct', identity: 'SP · client secret (vaulted)', tier: '—',
  health: 'healthy', healthDetail: 'Healthy', healthStatus: 'ok', subscriptionId: 's', source: 'sp-secret',
  scopeRg: null, lastTokenOkAt: '2026-07-04T09:00:00Z', lastRoleOkAt: '2026-07-04T09:00:01Z',
  lastRoleError: null, lastRoleBoxCount: 2, lastCostOkAt: null, lastCostError: null,
} as unknown as MtAccount;
const renderPanel = (over: Partial<MtAccount>, retrying = false) =>
  render(<MantineProvider><VerifyChecksPanel row={{ ...base, ...over } as MtAccount} retrying={retrying} /></MantineProvider>);

describe('VerifyChecksPanel — evidence freshness (Q2: a stale ✓ never reads as fresh)', () => {
  it('does not promote old cost evidence merely because a provider retry deadline is in the past', () => {
    renderPanel({ lastCostOkAt: '2026-07-04T08:00:00Z', lastCostRetryAt: '2026-07-04T08:01:00Z' });
    expect(screen.queryByText(/Billed-cost read verified/)).toBeNull();
    expect(screen.getByText(/Billed cost access/)).not.toHaveTextContent('✓');
  });
  it('sign-in failing NOW makes old role/cost approvals UNKNOWABLE — marked not re-verified, never ✓', () => {
    renderPanel({ healthStatus: 'token-error', health: 'down', healthDetail: 'Sign-in fails', lastCostOkAt: '2026-07-04T08:00:00Z' });
    const unknowable = screen.getAllByText(/Unknowable right now — sign-in is failing/);
    expect(unknowable.length).toBe(2); // role AND cost rows
    expect(screen.getAllByText(/NOT re-verified by this check/).length).toBe(2);
    expect(screen.queryByText(/Role usable/)).toBeNull(); // the old ✓ claim is gone
  });

  it('a fresh ✓ carries its probe time (freshness is visible, not implied)', () => {
    renderPanel({});
    expect(screen.getByText(/Role usable \(ok · /)).toBeTruthy();
  });

  it('while re-probing, the panel says THIS run will refresh the marks', () => {
    renderPanel({}, true);
    expect(screen.getByText(/Probing now — the marks below refresh with this run/)).toBeTruthy();
  });
});

describe('VerifyChecksPanel — check 3 is LIVE (Q1)', () => {
  it('cost access verified → green ✓ with its probe time', () => {
    renderPanel({ lastCostOkAt: '2026-07-04T09:00:02Z' });
    expect(screen.getByText(/Billed-cost read verified \(ok · /)).toBeTruthy();
  });

  it('cost access forbidden → △ with the sanitized reason AND the optional framing (VMs still work)', () => {
    renderPanel({ lastCostError: 'billed-cost access forbidden — grant “Cost Management Reader” on the subscription' });
    expect(screen.getByText(/billed-cost access forbidden.*optional: VMs still work/)).toBeTruthy();
    expect(screen.queryByText(/Design-forward/)).toBeNull();
  });

  it('never probed → an honest not-probed state (no fake claim either way)', () => {
    renderPanel({});
    expect(screen.getByText(/Not probed yet — runs after sign-in succeeds/)).toBeTruthy();
  });
});

describe('VerifyChecksPanel — rotated/unchecked identity inherits NOTHING (codex round finding)', () => {
  it('status unchecked (no live token) + leftover cost/role marks → honest not-probed states, never ✓', () => {
    renderPanel({ healthStatus: 'unchecked', health: 'degraded', healthDetail: 'Not checked yet', lastTokenOkAt: null, lastCostOkAt: '2026-07-04T08:00:00Z', lastRoleOkAt: '2026-07-04T08:00:00Z' });
    expect(screen.getByText(/Not probed yet — runs after sign-in succeeds/)).toBeTruthy(); // cost
    expect(screen.getByText(/Runs after sign-in succeeds\./)).toBeTruthy(); // role
    expect(screen.queryByText(/Role usable/)).toBeNull();
    expect(screen.queryByText(/Billed-cost read verified/)).toBeNull();
  });
});

// Owner finding 2026-07-04 (screenshot incident): the static "Needs the Cost Management Reader role"
// hint rendered under a TRANSIENT failure, so the owner misread "unavailable" as "role missing".
// The hint may only accompany the categories it is true advice for: forbidden, or not-probed-yet.
describe('VerifyChecksPanel — the cost hint claims only its category (transient ≠ forbidden)', () => {
  const HINT = /Needs the .Cost Management Reader. role/;
  it('transient unavailability does NOT show the grant-role hint', () => {
    renderPanel({ lastCostError: 'billed-cost service unavailable — transient; retry later' });
    expect(screen.queryByText(HINT)).toBeNull();
  });
  it('forbidden DOES show the grant-role hint', () => {
    renderPanel({ lastCostError: 'billed-cost access forbidden — grant “Cost Management Reader” on the subscription' });
    expect(screen.getByText(HINT)).toBeTruthy();
  });
  it('verified cost access does not nag about the role', () => {
    renderPanel({ lastCostOkAt: '2026-07-04T09:00:02Z' });
    expect(screen.queryByText(HINT)).toBeNull();
  });
  it('not-probed-yet keeps the hint as guidance', () => {
    renderPanel({});
    expect(screen.getByText(HINT)).toBeTruthy();
  });
  it('sign-in failing hides the hint (cost is unknowable; role advice is premature)', () => {
    renderPanel({ healthStatus: 'token-error', health: 'down', healthDetail: 'Sign-in fails' });
    expect(screen.queryByText(HINT)).toBeNull();
  });
});

describe('OptionalCostGrant — the grant screens offer the optional cost role (owner ask 2026-07-04)', () => {
  it('renders the az command at the SUBSCRIPTION scope with the optionality framing', () => {
    const { container } = render(<MantineProvider><OptionalCostGrant subscriptionId="sub-1" /></MantineProvider>);
    expect(container.textContent).toContain('Optional — billed cost');
    expect(container.textContent).toContain('--role "Cost Management Reader"');
    expect(container.textContent).toContain('/subscriptions/sub-1');
    expect(container.textContent).toMatch(/RG scope is not enough/);
  });
  it('falls back to placeholders when ids are unknown', () => {
    const { container } = render(<MantineProvider><OptionalCostGrant /></MantineProvider>);
    expect(container.textContent).toContain('<SUB_ID>');
    expect(container.textContent).toContain('<CLIENT_ID>');
  });
});

// Re-audit F1/F3 (owner: "hepsini düzelt", 2026-07-04): the hint gates on the STRUCTURED category
// when present (string sniffing stays only as the legacy fallback for rows probed before the field
// existed), and the transient state names its affordance (Re-check).
describe('VerifyChecksPanel — structured cost-error category drives the hint', () => {
  const HINT = /Needs the .Cost Management Reader. role/;
  it('category "forbidden" shows the hint even when the sanitized message lacks the word (catch path)', () => {
    renderPanel({ lastCostError: 'The account lacks permission for this operation', lastCostErrorCategory: 'forbidden' });
    expect(screen.getByText(HINT)).toBeTruthy();
  });
  it('category "transient" hides the hint regardless of the message wording', () => {
    renderPanel({ lastCostError: 'weird proxy said forbidden-ish things', lastCostErrorCategory: 'transient' });
    expect(screen.queryByText(HINT)).toBeNull();
  });
  it('legacy rows without the category still fall back to the string match', () => {
    renderPanel({ lastCostError: 'billed-cost access forbidden — grant “Cost Management Reader” on the subscription' });
    expect(screen.getByText(HINT)).toBeTruthy();
  });
  it('legacy rows with the catch-path safe message ("lacks permission") also read as forbidden (codex wave F1)', () => {
    renderPanel({ lastCostError: 'The account lacks permission for this operation' });
    expect(screen.getByText(HINT)).toBeTruthy();
  });
  it('the retry copy names the HOST\'s own verify button via retryLabel (codex wave F2)', () => {
    render(<MantineProvider><VerifyChecksPanel retryLabel="“Verify access”" row={{ ...base, lastCostError: 'billed-cost service unavailable — transient; retry later', lastCostErrorCategory: 'transient' } as MtAccount} /></MantineProvider>);
    expect(screen.getByText(/Verify access/)).toBeTruthy();
  });
  it('the transient state names its affordance: Re-check', () => {
    renderPanel({ lastCostError: 'billed-cost service unavailable — transient; retry later', lastCostErrorCategory: 'transient' });
    expect(screen.getByText(/Re-check/)).toBeTruthy();
  });
  it('forbidden does NOT carry the retry framing (its remedy is the grant, not a retry)', () => {
    renderPanel({ lastCostError: 'billed-cost access forbidden — grant “Cost Management Reader” on the subscription', lastCostErrorCategory: 'forbidden' });
    expect(screen.queryByText(/try again with/i)).toBeNull();
  });
});

// COST-401-GUIDANCE (GATE-B1 pick "A", owner 2026-07-04): the unauthorized category — the cost API
// REJECTED the subscription — is neither retryable nor grantable; the card says so and GUIDES the
// user through the three real checks behind a keyboard-reachable expander.
describe('VerifyChecksPanel — unauthorized cost category (rejected — not a role issue)', () => {
  const UNAUTHORIZED = { lastCostError: 'billed-cost access rejected by Azure Cost Management — not a role issue', lastCostErrorCategory: 'unauthorized' } as Partial<MtAccount>;
  const HINT = /Needs the .Cost Management Reader. role/;

  it('states the rejection and that a role grant will NOT fix it', () => {
    renderPanel(UNAUTHORIZED);
    expect(screen.getByText(/granting a role will NOT fix it/)).toBeTruthy();
  });
  it('shows NO grant-role hint and NO retry framing (neither remedy applies)', () => {
    renderPanel(UNAUTHORIZED);
    expect(screen.queryByText(HINT)).toBeNull();
    expect(screen.queryByText(/try again with/i)).toBeNull();
  });
  it('offers the "Why & how to fix" expander — closed by default (low-density, pick A), checklist revealed on click', async () => {
    renderPanel(UNAUTHORIZED);
    const toggle = screen.getByRole('button', { name: /why & how to fix/i });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    const { fireEvent } = await import('@testing-library/react');
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText(/Check the offer type/)).toBeTruthy();
    expect(screen.getByText(/MS-AZR-0036P/)).toBeTruthy();
    expect(screen.getByText(/Check the tenant/)).toBeTruthy();
    expect(screen.getByText(/up to 48 hours/)).toBeTruthy();
  });
  it('unauthorized + onAckCost → the acknowledge affordance; acknowledged rows show the undo + the acknowledged time; evidence stays visible', async () => {
    const onAckCost = (await import('vitest')).vi.fn();
    render(<MantineProvider><VerifyChecksPanel row={{ ...base, ...UNAUTHORIZED } as MtAccount} onAckCost={onAckCost} /></MantineProvider>);
    const ackBtn = screen.getByRole('button', { name: /acknowledge — stop the attention nag/i });
    const { fireEvent } = await import('@testing-library/react');
    fireEvent.click(ackBtn);
    expect(onAckCost).toHaveBeenCalledWith(true);
    // acknowledged row: undo + time; the evidence headline STAYS (suppression never hides the truth)
    render(<MantineProvider><VerifyChecksPanel row={{ ...base, ...UNAUTHORIZED, costAcknowledgedAt: '2026-07-04T10:00:00Z' } as MtAccount} onAckCost={onAckCost} /></MantineProvider>);
    expect(screen.getByText(/Acknowledged/)).toBeTruthy();
    expect(screen.getAllByText(/granting a role will NOT fix it/).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole('button', { name: /undo/i }));
    expect(onAckCost).toHaveBeenCalledWith(false);
  });

  it('an UNKNOWN future category renders neutrally: no retry promise, no role hint, no expander (fail honest)', () => {
    renderPanel({ lastCostError: 'something new', lastCostErrorCategory: 'weird-future' as never });
    expect(screen.queryByText(HINT)).toBeNull();
    expect(screen.queryByText(/try again with/i)).toBeNull();
    expect(screen.queryByRole('button', { name: /why & how to fix/i })).toBeNull();
    expect(screen.getByText(/something new/)).toBeTruthy(); // the disclosed reason still shows
  });
});

// cost-forbidden-guidance (owner 2026-07-04): Azure reports a MISSING role as HTTP 401 + RBACAccessDenied
// (classified 'forbidden' server-side since the same date), so the forbidden category — however it arrived —
// must GUIDE the grant step by step (role · scope · portal · pre-filled CLI · propagation lag), not just hint.
describe('VerifyChecksPanel — forbidden cost category gets the step-by-step grant guide', () => {
  const FORBIDDEN = {
    lastCostError: 'billed-cost access forbidden — grant “Cost Management Reader” on the subscription',
    lastCostErrorCategory: 'forbidden',
    subscriptionId: '0a0a0a01-1111-4111-8111-0a0a0a0a0a01',
    clientId: '1f2e3d4c-aaaa-4bbb-8ccc-1234567890ab',
  } as Partial<MtAccount>;

  it('offers the grant expander — closed by default; click reveals role, scope, portal path and the lag note', async () => {
    renderPanel(FORBIDDEN);
    const toggle = screen.getByRole('button', { name: /how to grant .cost management reader./i });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    const { fireEvent } = await import('@testing-library/react');
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText(/What to grant/)).toBeTruthy();
    expect(screen.getByText(/resource-group grant is not enough/)).toBeTruthy();
    expect(screen.getByText(/Access control \(IAM\)/)).toBeTruthy();
    expect(screen.getByText(/can take up to 10/)).toBeTruthy();
  });
  it('pre-fills the az command with this account’s subscription id and client id', async () => {
    const { container } = render(<MantineProvider><VerifyChecksPanel row={{ ...base, ...FORBIDDEN } as MtAccount} /></MantineProvider>);
    const { fireEvent } = await import('@testing-library/react');
    fireEvent.click(screen.getByRole('button', { name: /how to grant/i }));
    expect(container.textContent).toContain('--role "Cost Management Reader"');
    expect(container.textContent).toContain('/subscriptions/0a0a0a01-1111-4111-8111-0a0a0a0a0a01');
    expect(container.textContent).toContain('--assignee 1f2e3d4c-aaaa-4bbb-8ccc-1234567890ab');
  });
  it('falls back to placeholders when the ids are unknown (never a fabricated value)', async () => {
    const { container } = render(<MantineProvider><VerifyChecksPanel row={{ ...base, ...FORBIDDEN, subscriptionId: undefined, clientId: null } as MtAccount} /></MantineProvider>);
    const { fireEvent } = await import('@testing-library/react');
    fireEvent.click(screen.getByRole('button', { name: /how to grant/i }));
    expect(container.textContent).toContain('<CLIENT_ID>');
    expect(container.textContent).toContain('<SUB_ID>');
  });
  it('does NOT show the unauthorized checklist or its anti-guidance copy', () => {
    renderPanel(FORBIDDEN);
    expect(screen.queryByText(/granting a role will NOT fix it/)).toBeNull();
    expect(screen.queryByRole('button', { name: /why & how to fix/i })).toBeNull();
  });
  it('unauthorized does NOT show the grant expander (its remedy is not a grant)', () => {
    renderPanel({ lastCostError: 'billed-cost access rejected by Azure Cost Management — not a role issue', lastCostErrorCategory: 'unauthorized' });
    expect(screen.queryByRole('button', { name: /how to grant/i })).toBeNull();
  });
  it('legacy forbidden rows (no category — string fallback) also get the guide', () => {
    renderPanel({ lastCostError: 'billed-cost access forbidden — grant “Cost Management Reader” on the subscription' });
    expect(screen.getByRole('button', { name: /how to grant/i })).toBeTruthy();
  });
});

describe('VerifyChecksPanel — Monitoring check 4 (A5: live-proven ≠ declared, never conflated)', () => {
  it('a LIVE monitoring ok renders the verified ✓ card', () => {
    renderPanel({ lastMonitoringOkAt: '2026-07-19T09:00:00Z', lastMonitoringError: null });
    expect(screen.getByText(/✓ Monitoring \(activity log\)/)).toBeTruthy();
    expect(screen.getByText(/verified live/i)).toBeTruthy();
  });

  it('a DECLARED-only grant renders "declared, not verified" — NEVER the ✓', () => {
    renderPanel({ lastMonitoringOkAt: null, declaredGrants: { networkContributor: null, monitoringReader: '2026-07-10T00:00:00Z' } });
    expect(screen.getByText(/declared, not verified/)).toBeTruthy();
    expect(screen.queryByText(/✓ Monitoring/)).toBeNull();
  });

  it('a forbidden probe shows the categorized grant hint (✗), not a silent blank', () => {
    renderPanel({ lastMonitoringError: 'activity-log access forbidden — grant “Monitoring Reader” on the subscription' });
    expect(screen.getByText(/✗ Monitoring/)).toBeTruthy();
    expect(screen.getByText(/grant “Monitoring Reader”/)).toBeTruthy();
  });

  it('while sign-in is failing, an old monitoring ✓ reads unknowable — not re-verified (freshness rule)', () => {
    renderPanel({ healthStatus: 'token-error', health: 'down', healthDetail: 'Sign-in fails', lastMonitoringOkAt: '2026-07-01T08:00:00Z' });
    expect(screen.getByText(/\? Monitoring \(activity log\) — unknowable/)).toBeTruthy();
    expect(screen.getAllByText(/NOT re-verified/).length).toBeGreaterThan(0); // role/cost rows carry the same freshness copy
  });
});

describe('PortalCostStepBody — the portal/IAM path teaches the optional cost role (re-audit F2)', () => {
  it('names the role, the subscription scope, and the optionality', () => {
    const { container } = render(<MantineProvider><PortalCostStepBody /></MantineProvider>);
    expect(container.textContent).toContain('Cost Management Reader');
    expect(container.textContent).toMatch(/subscription/i);
    expect(container.textContent).toMatch(/optional/i);
    expect(container.textContent).toMatch(/VMs still work/);
  });
});
