import { describe, expect, it } from 'vitest';
import { DEFERRED_VIEWS, sectionOf, visibleNav, visibleSections, withoutViews, type SaasRole } from './SaasSidebar';
import { ROUTED_VIEWS, parseLocation, viewToPath } from '../lib/routes';

/**
 * REACHABILITY LOCK for the Assistant (UI-P1-003 wave 8; project rule 2026-07-19): every org role reaches it in a REAL
 * (non-mock) build — the nav entry exists for the role, it is not deferred, its section is in the sidebar and its path
 * routes — and the shell's runtime hide (the organisation has it turned off) removes exactly that entry and nothing else.
 */
const flat = (groups: ReturnType<typeof visibleNav>) => groups.flatMap((g) => g.items.map((i) => i.v));
const ORG_ROLES: SaasRole[] = ['admin', 'operator', 'finops', 'auditor', 'platform', 'viewer'];

describe('Assistant reachability (real build)', () => {
  it('every org role has the Assistant in the REAL nav and as a sidebar section of its own, before Settings', () => {
    for (const role of ORG_ROLES) {
      expect([role, flat(visibleNav(role, false, false))]).toEqual([role, expect.arrayContaining(['assistant'])]);
      const ids = visibleSections(role, false).map((s) => s.id);
      expect(ids).toContain('assistant');
      if (ids.includes('settings')) expect(ids.indexOf('assistant')).toBe(ids.indexOf('settings') - 1);
    }
    expect(sectionOf('assistant')?.label).toBe('Assistant');
  });

  it('it is never a deferred view', () => {
    expect(DEFERRED_VIEWS).not.toContain('assistant');
  });

  it('it has a path, and Settings → Assistant has one too', () => {
    expect(ROUTED_VIEWS).toContain('assistant');
    expect(viewToPath('assistant')).toBe('/assistant');
    expect(parseLocation('/assistant', '')).toEqual({ view: 'assistant', settingsTab: 'policies', entityId: null, legacy: false });
    expect(viewToPath('settings', 'assistant')).toBe('/settings/assistant');
    expect(parseLocation('/settings/assistant', '')).toEqual({ view: 'settings', settingsTab: 'assistant', entityId: null, legacy: false });
  });

  it('while the assistant is off the shell hides its section only', () => {
    const all = visibleSections('admin', false);
    const off = withoutViews(all, ['assistant']);
    expect(off.map((s) => s.id)).toEqual(all.map((s) => s.id).filter((id) => id !== 'assistant'));
    expect(withoutViews(all, [])).toBe(all);
  });
});
