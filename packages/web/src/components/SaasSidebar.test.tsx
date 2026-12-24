import { describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import { SaasSidebar, SectionTabs, navForRole, visibleNav, visibleSections, DEFERRED_VIEWS, normalizeRole, type SaasRole } from './SaasSidebar';

function renderSidebar(role: SaasRole, over: Partial<React.ComponentProps<typeof SaasSidebar>> = {}) {
  const onNavigate = vi.fn();
  render(
    <MantineProvider>
      <SaasSidebar role={role} activeView="boxes" onNavigate={onNavigate} {...over} />
    </MantineProvider>,
  );
  return { onNavigate };
}

describe('navForRole (RBAC-pure role→nav mapping)', () => {
  it('admin sees every group', () => {
    expect(navForRole('admin').map((g) => g.group)).toEqual([
      'Fleet', 'Connections', 'Cost', 'Organization', 'Billing', 'Observability', 'Assistant', 'Admin',
    ]);
  });

  it('operator: Fleet + Connections + Observability, but NO Cost/Org/Billing, and no Settings/Platform', () => {
    const g = navForRole('operator');
    expect(g.map((x) => x.group)).toEqual(['Fleet', 'Connections', 'Observability', 'Assistant']);
    const items = g.flatMap((x) => x.items.map((i) => i.v));
    expect(items).toContain('boxes');
    expect(items).not.toContain('create'); // creation spends money — server is org-admin-only, nav matches (codex R1-M8)
    expect(items).not.toContain('cost');
    expect(items).not.toContain('settings');
    expect(items).not.toContain('platform');
    expect(items).not.toContain('activity'); // oversight-only (admin/auditor) — not for operator
  });

  it('Activity log is oversight-only — only admin & auditor (not operator/finops)', () => {
    for (const r of ['admin', 'auditor'] as SaasRole[]) {
      expect(navForRole(r).flatMap((g) => g.items.map((i) => i.v))).toContain('activity');
    }
    for (const r of ['operator', 'finops'] as SaasRole[]) {
      expect(navForRole(r).flatMap((g) => g.items.map((i) => i.v))).not.toContain('activity');
    }
  });

  it('finops: Cost + Billing focused, no Create box / no Settings', () => {
    const items = navForRole('finops').flatMap((g) => g.items.map((i) => i.v));
    expect(items).toEqual(expect.arrayContaining(['cost', 'budgets', 'financials', 'billing']));
    expect(items).not.toContain('create');
    expect(items).not.toContain('settings');
  });

  it('auditor: read-only surfaces (no Create box, no Budgets-edit), but sees Activity + Cost view', () => {
    const items = navForRole('auditor').flatMap((g) => g.items.map((i) => i.v));
    expect(items).toEqual(expect.arrayContaining(['boxes', 'cost', 'financials', 'activity', 'permissions', 'members']));
    expect(items).not.toContain('create');
    expect(items).not.toContain('budgets'); // editing budgets is admin/finops
    expect(items).not.toContain('settings');
  });

  it('the Platform console follows the GLOBAL platformAdmin flag (legacy platform role still honored)', () => {
    expect(navForRole('platform').flatMap((g) => g.items.map((i) => i.v))).toContain('platform');
    expect(navForRole('admin', true).flatMap((g) => g.items.map((i) => i.v))).toContain('platform'); // global admin
    for (const r of ['admin', 'operator', 'finops', 'auditor'] as SaasRole[]) {
      expect(navForRole(r).flatMap((g) => g.items.map((i) => i.v))).not.toContain('platform');
    }
  });

  it('drops empty groups (no group header with zero visible items)', () => {
    for (const r of ['admin', 'operator', 'finops', 'auditor', 'platform'] as SaasRole[]) {
      expect(navForRole(r).every((g) => g.items.length > 0)).toBe(true);
    }
  });
});

describe('visibleNav (build-aware filter — GATE-A-deferred screens hidden in a real build)', () => {
  const ROLES: SaasRole[] = ['admin', 'operator', 'finops', 'auditor', 'platform'];
  const views = (role: SaasRole, mock: boolean) => visibleNav(role, mock).flatMap((g) => g.items.map((i) => i.v));
  it('real build (mockMode=false) HIDES every deferred screen the role would otherwise see (no 404)', () => {
    expect(views('admin', false)).not.toContain('connector'); // admin has connector by RBAC
    // 'domains' un-deferred 2026-12-06 (owner GATE-P-UI-F-015): add/prove/remove are real, so a real build shows it
    expect(views('admin', false)).toContain('domains');
    expect(views('platform', false)).toContain('platform'); // UN-DEFERRED 2026-07-19: its backend exists now
    expect(views('platform', false)).not.toContain('connector');
    expect(views('admin', false)).toContain('boxes'); // non-deferred screens stay
  });
  it('mock build (mockMode=true) = navForRole exactly (no filtering — deferred screens kept for demos)', () => {
    for (const r of ROLES) {
      expect(views(r, true)).toEqual(navForRole(r).flatMap((g) => g.items.map((i) => i.v)));
    }
  });
  it('never escalates RBAC + drops empty groups (the filter only REMOVES, never adds)', () => {
    for (const r of ROLES) {
      expect(visibleNav(r, false).every((g) => g.items.length > 0)).toBe(true);
      const allowed = new Set(navForRole(r).flatMap((g) => g.items.map((i) => i.v)));
      expect(views(r, false).every((v) => allowed.has(v))).toBe(true);
    }
  });
  it('DEFERRED_VIEWS is exactly the remaining GATE-A-deferred screens', () => {
    // platform un-deferred 2026-07-19 (backend exists); domains un-deferred 2026-12-06 (owner GATE-P-UI-F-015, UI-F-015)
    expect([...DEFERRED_VIEWS].sort()).toEqual(['connector']);
  });
});

describe('SaasSidebar (render + interaction)', () => {
  it('admin sees the Machines and Settings sections; clicking a section navigates to its first tab', async () => {
    const { onNavigate } = renderSidebar('admin');
    expect(screen.getByText('Machines')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Settings' })).toBeTruthy(); // the section holding Settings & policies
    await userEvent.click(screen.getByText('Machines'));
    expect(onNavigate).toHaveBeenCalledWith(expect.objectContaining({ v: 'boxes', cloud: 'azure', label: 'All machines' }));
  });

  it('lists one set of entries in the approved order, with no cloud switch anywhere', () => {
    renderSidebar('admin');
    const nav = screen.getByRole('navigation', { name: 'Primary' });
    expect(within(nav).getAllByRole('button').map((b) => b.textContent)).toEqual([
      'Overview', 'Machines', 'Existing machines', 'New machine', 'Cost', 'Cloud accounts', 'Assistant', 'Settings',
    ]);
    expect(within(nav).queryByRole('radiogroup')).toBeNull();
    expect(within(nav).queryByRole('group', { name: 'Cloud' })).toBeNull();
  });

  it('an AWS VM detail marks the section of the merged list it is folded into (Machines)', () => {
    renderSidebar('admin', { activeView: 'boxes', activeCloud: 'aws' });
    expect(screen.getByRole('button', { name: 'Machines' })).toHaveAttribute('aria-current', 'page');
  });

  it('nav items are keyboard-operable BUTTONS with aria-current on the active one (a11y §4.5)', () => {
    renderSidebar('admin', { activeView: 'boxes' });
    // A Mantine NavLink defaults to <a>; without href an <a> is not focusable. We render
    // it as a real <button> so it is natively tabbable + Enter/Space-activatable.
    const machines = screen.getByRole('button', { name: 'Machines' });
    expect(machines.tagName).toBe('BUTTON');
    expect(machines).toHaveAttribute('aria-current', 'page'); // active view is semantic, not colour-only
    // a non-active item is still a button, but not aria-current
    const create = screen.getByRole('button', { name: 'New machine' });
    expect(create.tagName).toBe('BUTTON');
    expect(create).not.toHaveAttribute('aria-current');
  });

  it('the New machine entry carries the locked badge when create is locked', () => {
    renderSidebar('admin', { lockedViews: ['create'] });
    expect(screen.getByRole('button', { name: 'New machine — locked, access not granted' })).toBeTruthy();
  });

  it('operator does NOT see admin-only items (Settings, Members, New machine — creation is org-admin/money)', () => {
    renderSidebar('operator');
    expect(screen.queryByRole('button', { name: 'Settings' })).toBeNull(); // no Settings section at all for an operator
    expect(screen.queryByText('Settings & policies')).toBeNull();
    expect(screen.queryByText('Members & invites')).toBeNull();
    expect(screen.queryByText('New machine')).toBeNull(); // aligned to the server's org-admin guard (codex R1-M8)
    expect(screen.getByText('Machines')).toBeTruthy();
  });

  it('the collapsed rail shows one labelled icon button per section', () => {
    renderSidebar('admin', { rail: true });
    const machines = screen.getByRole('button', { name: 'Machines' });
    expect(machines.textContent).toBe('');
    expect(machines).toHaveAttribute('aria-current', 'page');
  });
});

describe('normalizeRole (backend/session role → SaasRole, fail-safe)', () => {
  it('maps org-admin → admin (so org admins keep their actions)', () => {
    expect(normalizeRole('org-admin')).toBe('admin');
    expect(normalizeRole('admin')).toBe('admin');
  });
  it('passes through operator/finops/platform', () => {
    expect(normalizeRole('operator')).toBe('operator');
    expect(normalizeRole('finops')).toBe('finops');
    expect(normalizeRole('platform-operator')).toBe('platform');
  });
  it('fails SAFE: unknown/empty → least-privilege VIEWER (no finance/audit, never an escalation)', () => {
    expect(normalizeRole('wat')).toBe('viewer');
    expect(normalizeRole(null)).toBe('viewer');
    expect(normalizeRole(undefined)).toBe('viewer');
    expect(normalizeRole('auditor')).toBe('auditor'); // a real role still maps to itself
  });

  it('viewer (least-priv) sees ONLY non-sensitive reads — no Cost/Financials/Activity/Members/Settings', () => {
    const items = navForRole('viewer').flatMap((g) => g.items.map((i) => i.v));
    expect(items.sort()).toEqual(['overview', 'boxes', 'eviction', 'notifications', 'assistant'].sort()); // the Assistant reads only what the viewer's own routes allow (wave 8)
    for (const sensitive of ['cost', 'financials', 'activity', 'members', 'permissions', 'settings', 'create']) {
      expect(items).not.toContain(sensitive);
    }
  });
});

describe('the Templates nav entry (REQ-BOX-TEMPLATE)', () => {
  it('is drawn with the copy icon (a template is a copy to start again from), not the chip icon it shipped with', () => {
    // Templates is a TAB of the Machines section since the UI redesign (wave 1); the tab carries the view's icon.
    const machines = visibleSections('admin', false).find((s) => s.id === 'machines')!;
    render(<MantineProvider><SectionTabs tabs={machines.tabs} active={machines.tabs[0].key} onNavigate={vi.fn()} /></MantineProvider>);
    const link = screen.getByRole('tab', { name: /^Templates/ }); // a section tab is a real tab button (see SectionTabs)
    expect(link.querySelector('svg.tabler-icon-copy')).not.toBeNull();
    expect(link.querySelector('svg.tabler-icon-cpu')).toBeNull();
  });
});
