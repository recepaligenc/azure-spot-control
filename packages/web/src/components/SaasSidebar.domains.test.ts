import { describe, expect, it } from 'vitest';
import { DEFERRED_VIEWS, visibleNav } from './SaasSidebar';

// UI-F-015 reachability (CLAUDE.md REACHABILITY rule): Domains was deferred-hidden in a real build until 2026-12-06 (owner
// GATE-P-UI-F-015). Its nav roles stay ['admin'] = org-admin, the only role the server's domain mutations accept.
describe('UI-F-015 reachability — Domains is in the REAL nav for an org-admin only', () => {
  const flat = (groups: ReturnType<typeof visibleNav>) => groups.flatMap((g) => g.items.map((i) => i.v));
  it('an org-admin reaches Domains in a REAL (non-mock) build, and it is not deferred', () => {
    expect(flat(visibleNav('admin', false, false))).toContain('domains');
    expect(DEFERRED_VIEWS).not.toContain('domains');
  });
  it('an operator and a viewer do not see it', () => {
    expect(flat(visibleNav('operator', false, false))).not.toContain('domains');
    expect(flat(visibleNav('viewer', false, false))).not.toContain('domains');
  });
});
