import { describe, expect, it } from 'vitest';
import {
  BELL_VIEW, FOLDED_TABS, SECTIONS, hostTabKey, sectionOf, visibleSections, visibleWorkspaceNav, type SaasRole, type SaasView, type TabCloud, type TabDef,
} from './SaasSidebar';
import { ROUTED_VIEWS } from '../lib/routes';
import { awsMachinesVisible } from './machines-model';

/**
 * THE REACHABILITY LOCK FOR THE SECTION NAVIGATION (UI redesign 2026-12, wave 1; owner correction: no cloud switch).
 *
 * The sidebar lists one set of SECTIONS for Azure and AWS together; every (view, cloud) a role may open is a tab of one
 * of them (or the header bell). The RBAC source is unchanged — `visibleWorkspaceNav` per cloud — so the property that
 * matters is that grouping LOSES nothing: in a REAL (non-mock) build, every view a role could reach in either cloud is
 * reachable as a tab of exactly one section, and nothing a role may not open appears. Project rule (CLAUDE.md,
 * 2026-07-19): a screen is not done until its persona can navigate to it in a real build.
 */
const ROLES: SaasRole[] = ['admin', 'operator', 'finops', 'auditor', 'platform', 'viewer'];
const CLOUDS: TabCloud[] = ['azure', 'aws'];
const pair = (v: SaasView, cloud: TabCloud) => `${cloud}:${v}`;

/** Every (view, cloud) the RBAC layer lets the role open in a real build, the bell excluded. */
function allowedPairs(role: SaasRole, platformAdmin: boolean): string[] {
  return CLOUDS.flatMap((cloud) =>
    visibleWorkspaceNav(role, false, cloud, platformAdmin).flatMap((g) => g.items.map((i) => i.v)).filter((v) => v !== BELL_VIEW).map((v) => pair(v, cloud)));
}
/** The tabs that must exist for those: each allowed (view, cloud) by its own tab or the tab it is folded into (wave 3). */
function hostTabs(role: SaasRole, platformAdmin: boolean): string[] {
  return [...new Set(allowedPairs(role, platformAdmin).map((p) => FOLDED_TABS[p] ?? p))];
}

describe('visibleSections — every view a role may open, Azure and AWS, stays reachable (real build)', () => {
  for (const role of ROLES) {
    for (const platformAdmin of [false, true]) {
      it(`${role}${platformAdmin ? ' (global platform admin)' : ''}: every allowed (view, cloud) is a tab (or folded into a visible tab) of exactly one section, and nothing more`, () => {
        const tabs = visibleSections(role, false, platformAdmin).flatMap((s) => s.tabs.map((t) => pair(t.v, t.cloud)));
        expect(new Set(tabs).size).toBe(tabs.length); // exactly one section per (view, cloud)
        expect([...tabs].sort()).toEqual([...hostTabs(role, platformAdmin)].sort()); // nothing lost, nothing added
        // a folded screen is opened inside its host tab, so the host must be a tab this same role sees
        for (const p of allowedPairs(role, platformAdmin)) expect(tabs).toContain(FOLDED_TABS[p] ?? p);
      });
    }
  }

  it('the eight entries follow the approved mock order (the Assistant before Settings, wave 8), and a section with no visible tab is absent', () => {
    const ids = (role: SaasRole) => visibleSections(role, false).map((s) => s.label);
    expect(ids('admin')).toEqual(['Overview', 'Machines', 'Existing machines', 'New machine', 'Cost', 'Cloud accounts', 'Assistant', 'Settings']);
    expect(ids('operator')).toEqual(['Overview', 'Machines', 'Cloud accounts', 'Assistant']);
    expect(ids('viewer')).toEqual(['Overview', 'Machines', 'Assistant']);
    for (const role of ROLES) {
      expect(visibleSections(role, false).every((s) => s.tabs.length > 0)).toBe(true);
    }
  });

  it('Overview is the FIRST entry for every role, a single screen (no tab strip), in a real build (UI redesign wave 2)', () => {
    for (const role of ROLES) {
      for (const platformAdmin of [false, true]) {
        const first = visibleSections(role, false, platformAdmin)[0];
        expect(first.id).toBe('overview');
        expect(first.singleView).toBe(true);
        expect(first.tabs).toEqual([{ key: 'azure:overview', v: 'overview', cloud: 'azure', label: 'Overview' }]);
      }
    }
    expect(ROUTED_VIEWS).toContain('overview');
  });

  it('an admin finds the Azure and AWS screens side by side as tabs (real build)', () => {
    const byLabel = Object.fromEntries(visibleSections('admin', false).map((s) => [s.label, s.tabs.map((t) => t.label)]));
    // 'Domains' joined the real-build tabs when it was un-deferred 2026-12-06 (owner GATE-P-UI-F-015)
    expect(byLabel['Machines']).toEqual(['All machines', 'Templates', 'Eviction & spot', 'Domains']);
    expect(byLabel['Existing machines']).toEqual(['Existing VMs']); // one page since UI redesign wave 5 (no tab row)
    expect(byLabel['New machine']).toEqual(['Create box']);
    expect(byLabel['Cost']).toEqual(['Overview', 'Budgets', 'By account', 'AWS tagged cost']); // the approved mock's tab order (wave 5)
    expect(byLabel['Cloud accounts']).toEqual(['Accounts', 'Permissions', 'Event sources']);
    expect(byLabel['Settings']).toEqual(['Settings & policies', 'Members & invites', 'Roles & RBAC', 'Subscription & seats', 'Activity log']);
  });

  it('UI redesign wave 7: the AWS accounts are rows of the ONE Accounts list, reachable by exactly the roles that had the AWS accounts tab', () => {
    // The former AWS accounts tab was the `accounts` nav item in the AWS workspace: same item, same roles.
    const audience: SaasRole[] = ['admin', 'operator', 'auditor', 'platform'];
    for (const role of ROLES) {
      const tabs = visibleSections(role, false).flatMap((s) => s.tabs.map((t) => t.key));
      expect([role, tabs.includes('azure:accounts')]).toEqual([role, audience.includes(role)]);
      expect(tabs).not.toContain('aws:accounts');
      expect(visibleWorkspaceNav(role, false, 'aws').flatMap((g) => g.items.map((i) => i.v))).not.toContain('accounts');
    }
    expect(sectionOf('accounts')?.id).toBe('accounts');
    expect(sectionOf('accounts', 'aws')).toBeUndefined();
  });

  it('UI redesign wave 3: the AWS virtual machines are rows of the merged Machines list, for exactly the roles whose AWS nav holds them', () => {
    expect(FOLDED_TABS).toEqual({ 'aws:boxes': 'azure:boxes' });
    for (const role of ROLES) {
      const tabs = visibleSections(role, false).flatMap((s) => s.tabs.map((t) => t.key));
      const awsBoxes = visibleWorkspaceNav(role, false, 'aws').some((g) => g.items.some((i) => i.v === 'boxes'));
      expect(tabs).not.toContain('aws:boxes');
      expect(tabs).toContain('azure:boxes'); // the merged list itself: every role
      expect([role, awsMachinesVisible(role, false)]).toEqual([role, awsBoxes]); // AWS rows exactly where the AWS nav had machines
    }
    expect(['admin', 'operator', 'auditor', 'platform'].every((r) => awsMachinesVisible(r as SaasRole, false))).toBe(true);
    expect(hostTabKey('boxes', 'aws')).toBe('azure:boxes'); // an AWS VM detail opens under the merged list's tab
  });

  it('the deferred screen stays out of a real build and in a mock one (Connector under Cloud accounts); Domains is in both', () => {
    const tabs = (mock: boolean, id: string) =>
      visibleSections('admin', mock).find((s) => s.id === id)?.tabs.map((t) => t.v) ?? [];
    // Domains was deferred until 2026-12-06; owner GATE-P-UI-F-015 un-deferred it (add/prove/remove are real now)
    expect(tabs(false, 'machines')).toContain('domains');
    expect(tabs(false, 'accounts')).not.toContain('connector');
    expect(tabs(true, 'machines')).toContain('domains');
    expect(tabs(true, 'accounts')).toContain('connector');
  });

  it('every routed view has an Azure tab in exactly one section or is the bell; AWS tabs exist only for AWS nav views', () => {
    const defs = SECTIONS.flatMap((s) => s.tabs as readonly TabDef[]);
    const azure = [...defs.filter((t) => (t.cloud ?? 'azure') === 'azure').map((t) => t.v), BELL_VIEW];
    expect([...azure].sort()).toEqual([...ROUTED_VIEWS].sort());
    expect(new Set(azure).size).toBe(azure.length);
    const aws = defs.filter((t) => t.cloud === 'aws').map((t) => t.v);
    expect(new Set(aws).size).toBe(aws.length);
    expect([...aws].sort()).toEqual(['cost']);
    expect(sectionOf(BELL_VIEW)).toBeUndefined();
    expect(sectionOf('boxes', 'aws')?.id).toBe('machines'); // folded into the merged list (wave 3)
  });
});
