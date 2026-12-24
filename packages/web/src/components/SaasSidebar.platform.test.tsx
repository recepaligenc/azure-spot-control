import { describe, expect, it } from 'vitest';
import { DEFERRED_VIEWS, navForRole, visibleNav } from './SaasSidebar';

describe('Platform console reachability (the missing-rule regression: nav gate + deferred list)', () => {
  const flat = (groups: ReturnType<typeof visibleNav>) => groups.flatMap((g) => g.items.map((i) => i.v));

  it('a GLOBAL platform admin sees the Platform console in a REAL (non-mock) build', () => {
    expect(flat(visibleNav('admin', false, true))).toContain('platform');
  });

  it('an org-admin WITHOUT the global role never sees it (customer org admins)', () => {
    expect(flat(visibleNav('admin', false, false))).not.toContain('platform');
    expect(flat(navForRole('admin'))).not.toContain('platform');
  });

  it("'platform' is no longer a deferred view — its backend exists now", () => {
    expect(DEFERRED_VIEWS).not.toContain('platform');
  });

  it('Event sources is reachable in a REAL build for the roles that can read it, and never deferred (2026-09-19)', () => {
    for (const r of ['admin', 'operator', 'auditor'] as const) expect(flat(visibleNav(r, false, false))).toContain('events');
    expect(flat(visibleNav('finops', false, false))).not.toContain('events');
    expect(DEFERRED_VIEWS).not.toContain('events');
  });
});

describe('LIFE-1 W6 reachability — Box operations and Kept disks live on the Boxes page', () => {
  const flat = (groups: ReturnType<typeof visibleNav>) => groups.flatMap((g) => g.items.map((i) => i.v));
  it('an org-admin reaches Boxes in a REAL (non-mock) build, and it is never deferred', () => {
    expect(flat(visibleNav('admin', false, false))).toContain('boxes');
    expect(DEFERRED_VIEWS).not.toContain('boxes');
  });
});

describe('REQ-BOX-TEMPLATE reachability — Templates is in the REAL nav for the roles that may read it, and is never deferred', () => {
  const flat = (groups: ReturnType<typeof visibleNav>) => groups.flatMap((g) => g.items.map((i) => i.v));
  const group = (role: Parameters<typeof visibleNav>[0]) => visibleNav(role, false, false).find((g) => g.items.some((i) => i.v === 'templates'))?.group;
  it('an org-admin and every member role (operator · finops · auditor) reach Templates in a REAL (non-mock) build, under Fleet', () => {
    for (const r of ['admin', 'operator', 'finops', 'auditor'] as const) {
      expect(flat(visibleNav(r, false, false))).toContain('templates');
      expect(group(r)).toBe('Fleet');
    }
  });
  it('the platform role (a global operator) is in the nav model too; the least-privilege `viewer` fallback keeps its three reads only', () => {
    expect(flat(visibleNav('platform', false, true))).toContain('templates');
    expect(flat(visibleNav('viewer', false, false))).not.toContain('templates');
  });
  it('it is not a deferred view, so a real build never hides it', () => {
    expect(DEFERRED_VIEWS).not.toContain('templates');
    expect(flat(visibleNav('admin', false, false))).toContain('templates');
    expect(flat(visibleNav('admin', true, false))).toContain('templates'); // …nor does mock mode change it
  });
});
