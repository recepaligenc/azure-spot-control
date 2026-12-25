import type { ComponentType, ReactNode } from 'react';
import { ActionIcon, Badge, Box, NavLink, Stack, Tabs, Tooltip } from '@mantine/core';
import {
  IconBell,
  IconBolt,
  IconBox,
  IconCloud,
  IconCoin,
  IconCopy,
  IconCreditCard,
  IconHistory,
  IconKey,
  IconLayoutDashboard,
  IconMessage,
  IconPlugConnected,
  IconReceipt2,
  IconServer2,
  IconEye,
  IconServerCog,
  IconSettings,
  IconShieldLock,
  IconSquarePlus,
  IconUsers,
  IconWallet,
  IconWebhook,
  IconWorld,
  type IconProps,
} from '../icons';

/**
 * The multi-tenant SaaS shell sidebar. Two product requirements, encoded as tested code:
 *  1. ONE PLACE FOR EVERY CLOUD — Azure and AWS screens sit in the same sections, an AWS screen as its own tab beside
 *     the Azure one. There is no cloud switch (owner correction to UI-P1-003-W1, approved "Mock 2").
 *  2. THE SIDEBAR IS ROLE-DYNAMIC — sections (and their tabs) appear only for roles that may use them.
 *
 * Two layers (UI redesign 2026-12, wave 1): `SAAS_NAV` / `navForRole` / `visibleNav` / `visibleWorkspaceNav` stay the
 * RBAC source of truth for WHICH views a role may open in each cloud; `SECTIONS` / `visibleSections` only GROUP those
 * (view, cloud) pairs into the sidebar sections, each becoming a tab of its section. The section layer can only drop
 * what the RBAC layer hides — it never adds a view.
 *
 * Presentational + RBAC-pure: visibility comes from `navForRole` (unit-testable without rendering). The REAL
 * authorization is always re-enforced server-side per membership — this only shapes what's offered (§5.2: UI hiding
 * is not authorization). Additive: lives alongside the existing single-tenant Layout; the app migrates page-by-page.
 */
export type SaasRole = 'admin' | 'operator' | 'finops' | 'auditor' | 'platform' | 'viewer';
export type Workspace = 'azure' | 'aws' | 'gcp' | 'all';
export type SaasView =
  | 'overview'
  | 'boxes' | 'create' | 'templates' | 'domains' | 'eviction' | 'governance'
  | 'accounts' | 'connector' | 'permissions' | 'events'
  | 'cost' | 'budgets' | 'financials'
  | 'members' | 'roles' | 'billing'
  | 'activity' | 'notifications'
  | 'assistant'
  | 'settings' | 'platform';

const ALL: SaasRole[] = ['admin', 'operator', 'finops', 'auditor', 'platform'];
// Non-sensitive read surfaces are visible to everyone, INCLUDING the least-privilege `viewer` fallback.
const ALL_INC_VIEWER: SaasRole[] = [...ALL, 'viewer'];
export interface NavItem { v: SaasView; label: string; roles: SaasRole[]; badge?: string }
export interface NavGroup { group: string; items: NavItem[] }

/** The full nav model. Each item lists the roles that may see it (RBAC-shaped, §4.0). */
export const SAAS_NAV: NavGroup[] = [
  { group: 'Fleet', items: [
    // UI redesign wave 2: the home screen. Every member: each card inside it reads only what the role's own routes allow
    // (the money cards appear only for the cost roles), so the screen itself is not role-gated.
    { v: 'overview', label: 'Overview', roles: ALL_INC_VIEWER },
    { v: 'boxes', label: 'Boxes', roles: ALL_INC_VIEWER },
    { v: 'create', label: 'Create box', roles: ['admin'] }, // server enforces org-admin (money) — nav aligned, no 403 dead-end (codex R1-M8)
    // REQ-BOX-TEMPLATE (GATE B1 pick A): saved settings of deleted boxes. Everyone reads (the list is member-readable);
    // starting, renaming and deleting are org-admin and gated inside the screen — the server re-checks every one.
    { v: 'templates', label: 'Templates', roles: ALL }, // not the least-privilege `viewer` fallback (unknown role): it keeps the three non-sensitive reads only
    { v: 'domains', label: 'Domains', roles: ['admin'] },
    { v: 'eviction', label: 'Eviction & spot', roles: ALL_INC_VIEWER },
    // GAP-CONN A1: unmanaged discovery report — read roles mirror the /mt/governance/unmanaged-report gate. UI redesign
    // wave 5: the one Existing machines page — the unmanaged report, the read-only cost tracking of observed VMs (the former
    // `observe` view, same roles; its old `/observe` link opens this view, see lib/routes.ts) and the AWS inventory.
    { v: 'governance', label: 'Existing VMs', roles: ['admin', 'finops', 'auditor'] },
  ] },
  { group: 'Connections', items: [
    { v: 'accounts', label: 'Cloud accounts', roles: ['admin', 'operator', 'auditor', 'platform'] },
    { v: 'connector', label: 'Connector health', roles: ['admin', 'operator', 'auditor', 'platform'] },
    { v: 'permissions', label: 'Permissions', roles: ['admin', 'auditor'] }, // matches the /mt/permissions gate
    // The source LIST is member-readable (event-sources.controller.ts has no role on GET); the delivery log and every
    // mutation are org-admin, gated inside the screen. Same audience as Cloud accounts, whose events these are.
    { v: 'events', label: 'Event sources', roles: ['admin', 'operator', 'auditor', 'platform'] },
  ] },
  { group: 'Cost', items: [
    { v: 'cost', label: 'Cost & FinOps', roles: ['admin', 'finops', 'auditor'] },
    { v: 'budgets', label: 'Budgets', roles: ['admin', 'finops'] },
    { v: 'financials', label: 'Account financials', roles: ['admin', 'finops', 'auditor'] },
  ] },
  { group: 'Organization', items: [
    { v: 'members', label: 'Members & invites', roles: ['admin', 'auditor'] },
    { v: 'roles', label: 'Roles & RBAC', roles: ['admin', 'auditor'] },
  ] },
  { group: 'Billing', items: [
    { v: 'billing', label: 'Subscription & seats', roles: ['admin', 'finops', 'auditor'] }, // finance + oversight read
  ] },
  { group: 'Observability', items: [
    { v: 'activity', label: 'Activity log', roles: ['admin', 'auditor'] }, // oversight-only (matches the mt-audit backend @Roles)
    { v: 'notifications', label: 'Notifications', roles: ALL_INC_VIEWER },
  ] },
  // UI-P1-003 wave 8: the read-only Assistant. Every member, the org `viewer` included — the API lets any member ask
  // (`ANY_MEMBER`), and each answer reads only what the asker's own role may see, re-checked server-side per record. The
  // shell also hides it while the organisation has the assistant turned off (`hiddenViews`).
  { group: 'Assistant', items: [
    { v: 'assistant', label: 'Assistant', roles: ALL_INC_VIEWER },
  ] },
  { group: 'Admin', items: [
    { v: 'settings', label: 'Settings & policies', roles: ['admin'] },
    { v: 'platform', label: 'Platform console', roles: ['platform'] },
  ] },
];

// AWS provides dedicated read-only inventory and connection screens.
// Google Cloud and the aggregate workspace remain deferred.
export const WORKSPACES: { id: Workspace; name: string; color: string; comingSoon?: boolean }[] = [
  { id: 'azure', name: 'Azure', color: 'blue' },
  { id: 'aws', name: 'AWS', color: 'orange' },
  { id: 'gcp', name: 'Google Cloud', color: 'green', comingSoon: true },
  { id: 'all', name: 'All clouds', color: 'indigo', comingSoon: true },
];

/** PURE: the nav groups a role may see, with empty groups dropped. The single source of the role→nav mapping. */
export function navForRole(role: SaasRole, platformAdmin = false): NavGroup[] {
  return SAAS_NAV
    // the Platform console follows the GLOBAL platform role (users.role === 'admin'), not the org role —
    // a customer org's admin (org-admin) must never see it, the operator always does (server re-checks, §5.2)
    .map((g) => ({ group: g.group, items: g.items.filter((i) => i.roles.includes(role) || (platformAdmin && i.v === 'platform')) }))
    .filter((g) => g.items.length > 0);
}

/**
 * Screens DEFERRED at GATE A (owner, 2026-06-28, recorded in process/lifecycle.json + docs/DOMAIN.md §11): their
 * backends are intentionally un-built. They stay available in MOCK mode (so the design is demoable) but are HIDDEN in
 * a real build — otherwise a real-mode user clicks them and hits a 404. Connector (data-plane infra) is the one left.
 */
// 'platform' UN-DEFERRED 2026-07-19: its backend now EXISTS (GET /mt/platform/orgs + /platform/billing/*).
// 'domains' un-deferred 2026-12-06, owner GATE-P-UI-F-015: add, prove and remove a domain are real (GET/POST
// /v1/mt/domains, :id/challenge, :id/verify, DELETE :id); certificates and activator routing are still not wired, and the
// screen says so.
export const DEFERRED_VIEWS: SaasView[] = ['connector'];

/** The RBAC nav (navForRole) further filtered for the BUILD: a real (non-mock) build hides the deferred screens so a
 *  real-mode user never lands on a 404; mock mode keeps them for design demos. RBAC stays in navForRole (pure/tested). */
export function visibleNav(role: SaasRole, mockMode: boolean, platformAdmin = false): NavGroup[] {
  return navForRole(role, platformAdmin)
    .map((g) => ({ group: g.group, items: g.items.filter((i) => mockMode || !DEFERRED_VIEWS.includes(i.v)) }))
    .filter((g) => g.items.length > 0);
}

/**
 * Keep provider-specific Azure operations out of the AWS workspace. AWS accounts are not an AWS-workspace view since UI
 * redesign wave 7: they are rows of the ONE Cloud accounts list (the `accounts` view, same roles), and
 * `/accounts?cloud=aws` opens that list filtered to AWS.
 */
export function visibleWorkspaceNav(role: SaasRole, mockMode: boolean, workspace: Workspace, platformAdmin = false): NavGroup[] {
  const groups = visibleNav(role, mockMode, platformAdmin);
  return workspace === 'aws'
    ? groups.map(g => ({ ...g, items: g.items.filter(i => i.v === 'cost' || (i.v === 'boxes' && ['admin', 'operator', 'auditor', 'platform'].includes(role))).map(i => i.v === 'boxes' ? { ...i, label: 'Virtual machines' } : i.v === 'cost' ? { ...i, label: 'Tagged cost' } : i) })).filter(g => g.items.length > 0)
    : groups;
}

/**
 * Which nav views are LOCKED because the required Azure capability is not effective on any account (design §7 /
 * codex F11). PURE + unit-testable. Deliberately MINIMAL: only `create` is capability-gated in the nav — cost /
 * monitoring screens degrade INTERNALLY (retail estimates + stored history never need `cost-billed`, F11), so
 * blanket-locking their nav would wrongly hide working data. A locked item stays VISIBLE + clickable (the target
 * shows the grant guidance) — never a dead erroring link (§4.0 RBAC-UI). The REAL gate is always server-side.
 */
const VIEW_CAPABILITY: Partial<Record<SaasView, string>> = { create: 'create' };
/**
 * WHICH account's capabilities decide a nav lock (owner decision 2026-07-27, decision-list row 18). PURE.
 *
 * Every gated view today is ACCOUNT-SPECIFIC (`create` — you create a box IN an account), and the union across all
 * accounts was the wrong question for it: with two accounts where only one may create, the union left "Create"
 * unlocked while the account actually selected could not do it, so the user reached the screen and failed there
 * instead of seeing why. The owner chose the ACTIVE SELECTED ACCOUNT.
 *
 * With NO account selected — or a selection that no longer matches any account — the UNION stands in. Locking on
 * "nothing is selected" would leave a user with perfectly good accounts staring at a locked item for no stated
 * reason, and they can still open the screen and choose an account there. (Org-WIDE views, when any are gated,
 * keep the union by nature: cost and finance are not about one account. None exist yet, which is why this returns
 * a single set rather than two.)
 */
export function effectiveCapabilitiesFor(
  accountIds: readonly string[],
  capsByAccount: readonly { key: string; effective: boolean }[][],
  selectedAccountId: string | null | undefined,
): Set<string> {
  const idx = selectedAccountId ? accountIds.indexOf(selectedAccountId) : -1;
  const source = idx >= 0 ? (capsByAccount[idx] ?? []) : capsByAccount.flat();
  const out = new Set<string>();
  for (const c of source) if (c.effective) out.add(c.key);
  return out;
}

export function lockedNavViews(effectiveCapabilities: ReadonlySet<string>): SaasView[] {
  return (Object.entries(VIEW_CAPABILITY) as [SaasView, string][])
    .filter(([, cap]) => !effectiveCapabilities.has(cap))
    .map(([view]) => view);
}

/** Map a backend/session role name to the UI's SaasRole. FAIL-SAFE: an unknown role → least privilege
 *  (`auditor`, read-only), never an accidental escalation. Wire the shell with `normalizeRole(orgRole)` so the
 *  org-scoped `org-admin` doesn't silently lose its actions (codex). */
export function normalizeRole(role: string | null | undefined): SaasRole {
  switch (role) {
    case 'admin':
    case 'org-admin':
      return 'admin';
    case 'operator':
      return 'operator';
    case 'finops':
      return 'finops';
    case 'platform':
    case 'platform-operator':
      return 'platform';
    case 'auditor':
      return 'auditor';
    default:
      return 'viewer'; // unknown/malformed/new role → least privilege (non-sensitive read only), never finance/audit
  }
}


/** The cloud a section tab's screen belongs to. Selecting an AWS tab puts the shell's `workspace` on `aws`. */
export type TabCloud = 'azure' | 'aws';
/** One tab of a section: an existing screen (`v`) in one cloud. `label` overrides the view's nav label. */
export interface TabDef { v: SaasView; cloud?: TabCloud; label?: string }
export interface SectionDef { id: string; label: string; icon: ComponentType<IconProps>; tabs: readonly TabDef[] }

/**
 * The sidebar SECTIONS (UI redesign 2026-12, approved "Mock 2": one ungrouped list, no cloud switch). Azure and AWS are
 * managed in the same place: each section's TABS are existing screens, and a screen with an AWS variant gets an AWS tab
 * of its own beside the Azure one. A tab is identified by (view, cloud). `notifications` belongs to no section — it is
 * reached from the header bell (`BELL_VIEW`). Exhaustiveness (every view placed exactly once per cloud, or the bell) is
 * a kept test. Adding a section is one entry here.
 */
export const SECTIONS = [
  { id: 'overview', label: 'Overview', icon: IconLayoutDashboard, tabs: [{ v: 'overview' }] },
  // UI redesign wave 3: ONE list of Azure boxes and AWS virtual machines (AWS rows, and their detail, live in it — see
  // FOLDED_TABS).
  { id: 'machines', label: 'Machines', icon: IconServer2, tabs: [
    { v: 'boxes', label: 'All machines' },
    { v: 'templates' }, { v: 'eviction' }, { v: 'domains' },
  ] },
  // UI redesign wave 5: ONE page (no tab row) for the machines we did not create — unmanaged, observed and AWS.
  { id: 'existing', label: 'Existing machines', icon: IconEye, tabs: [{ v: 'governance' }] },
  { id: 'create', label: 'New machine', icon: IconSquarePlus, tabs: [{ v: 'create' }] },
  // UI redesign wave 5: the approved mock's tab order. The mock's Export tab is a part of the Overview page (no view of
  // its own), so the row has four tabs.
  { id: 'cost', label: 'Cost', icon: IconCoin, tabs: [
    { v: 'cost', label: 'Overview' },
    { v: 'budgets' },
    { v: 'financials', label: 'By account' },
    { v: 'cost', cloud: 'aws', label: 'AWS tagged cost' },
  ] },
  // UI redesign wave 7: ONE list of Azure and AWS accounts (each account's own pages are tabs of its detail).
  { id: 'accounts', label: 'Cloud accounts', icon: IconCloud, tabs: [
    { v: 'accounts', label: 'Accounts' },
    { v: 'connector' }, { v: 'permissions' }, { v: 'events' },
  ] },
  // UI redesign wave 8: the Assistant (its own Assistant / Events tabs live inside the page), before Settings.
  { id: 'assistant', label: 'Assistant', icon: IconMessage, tabs: [{ v: 'assistant' }] },
  { id: 'settings', label: 'Settings', icon: IconSettings, tabs: [
    { v: 'settings' }, { v: 'members' }, { v: 'roles' }, { v: 'billing' }, { v: 'activity' }, { v: 'platform' },
  ] },
] as const satisfies readonly SectionDef[];
export type SectionId = (typeof SECTIONS)[number]['id'];
/** The one view outside every section: the header bell opens it. */
export const BELL_VIEW: SaasView = 'notifications';

/** A visible tab: its stable key (the Tabs value), its screen, its cloud and its label. */
export interface NavTab { key: string; v: SaasView; cloud: TabCloud; label: string }
/** A visible section. `singleView` = the section is one screen by definition (its page title is the section label). */
export interface NavSection { id: SectionId; label: string; icon: ComponentType<IconProps>; singleView: boolean; tabs: NavTab[] }

export const tabKey = (v: SaasView, cloud: TabCloud): string => `${cloud}:${v}`;

/**
 * (view, cloud) screens with no tab of their own: they are reached INSIDE another tab's screen, which is marked active
 * while they are open. AWS virtual machines (the AWS `boxes` view) are rows of the merged Machines list since UI redesign
 * wave 3; only an AWS VM's detail still opens in the AWS workspace (`/boxes/<id>?cloud=aws`), under that list's tab.
 */
export const FOLDED_TABS: Readonly<Record<string, string>> = { [tabKey('boxes', 'aws')]: tabKey('boxes', 'azure') };
/** PURE: the key of the tab that hosts the screen (view, cloud) — its own tab, or the tab it is folded into. */
export function hostTabKey(view: SaasView, cloud: TabCloud): string {
  const key = tabKey(view, cloud);
  return FOLDED_TABS[key] ?? key;
}

/** PURE: the section holding the tab (view, cloud) — or the tab it is folded into; undefined for the bell view and for a
 *  view with no tab there. */
export function sectionOf(view: SaasView, cloud: TabCloud = 'azure'): (typeof SECTIONS)[number] | undefined {
  const host = hostTabKey(view, cloud);
  return SECTIONS.find((s) => (s.tabs as readonly TabDef[]).some((t) => tabKey(t.v, t.cloud ?? 'azure') === host));
}

/**
 * PURE: the sections a role sees, each with its visible tabs, built ON `visibleWorkspaceNav` (so RBAC and the real-build
 * deferral stay in one place): a tab appears only when that cloud's nav holds its view for this role. A section with no
 * visible tab is absent; the section layer never adds a view.
 */
export function visibleSections(role: SaasRole, mockMode: boolean, platformAdmin = false): NavSection[] {
  const navItems = (cloud: TabCloud) =>
    new Map(visibleWorkspaceNav(role, mockMode, cloud, platformAdmin).flatMap((g) => g.items).map((i) => [i.v, i] as const));
  const byCloud: Record<TabCloud, Map<SaasView, NavItem>> = { azure: navItems('azure'), aws: navItems('aws') };
  return SECTIONS
    .map((s) => ({
      id: s.id,
      label: s.label,
      icon: s.icon,
      singleView: s.tabs.length === 1,
      tabs: (s.tabs as readonly TabDef[]).flatMap((t): NavTab[] => {
        const cloud = t.cloud ?? 'azure';
        const item = byCloud[cloud].get(t.v);
        return item ? [{ key: tabKey(t.v, cloud), v: t.v, cloud, label: t.label ?? item.label }] : [];
      }),
    }))
    .filter((s) => s.tabs.length > 0);
}

/** PURE: the sections with some views taken out (a section left with no tab disappears). Never adds a view. */
export function withoutViews(sections: NavSection[], hidden: readonly SaasView[]): NavSection[] {
  if (hidden.length === 0) return sections;
  return sections.map((s) => ({ ...s, tabs: s.tabs.filter((t) => !hidden.includes(t.v)) })).filter((s) => s.tabs.length > 0);
}

/**
 * Per-view icon (section tabs are always icon + label). Each icon names its capability so the navigation reads at a
 * glance.
 */
export const VIEW_ICON: Record<SaasView, ComponentType<IconProps>> = {
  overview: IconLayoutDashboard,
  boxes: IconBox,
  governance: IconServer2,
  create: IconSquarePlus,
  templates: IconCopy,
  domains: IconWorld,
  eviction: IconBolt,
  accounts: IconCloud,
  connector: IconPlugConnected,
  permissions: IconKey,
  events: IconWebhook,
  cost: IconCoin,
  budgets: IconWallet,
  financials: IconReceipt2,
  members: IconUsers,
  roles: IconShieldLock,
  billing: IconCreditCard,
  activity: IconHistory,
  notifications: IconBell,
  assistant: IconMessage,
  settings: IconSettings,
  platform: IconServerCog,
};

const lockedName = (label: string) => `${label} — locked, access not granted`;
/** Only Azure tabs are capability-gated: `lockedViews` names Azure capabilities (see `lockedNavViews`). */
const tabLocked = (t: NavTab, lockedViews: readonly SaasView[]) => t.cloud === 'azure' && lockedViews.includes(t.v);

/**
 * The sidebar: one entry per section visible to the role, Azure and AWS together (no cloud switch). Clicking a section
 * opens its FIRST visible tab (`onNavigate(tab)`); the shell decides the cloud from the tab.
 *
 * `rail` = the collapsed desktop rail: icons only, each a labelled button with a tooltip. The shell passes it only at
 * the `sm` breakpoint and up; the mobile drawer always shows labels.
 */
export function SaasSidebar({
  role,
  platformAdmin = false,
  activeView,
  activeCloud = 'azure',
  onNavigate,
  lockedViews = [],
  rail = false,
  hiddenViews = [],
}: {
  role: SaasRole;
  platformAdmin?: boolean;
  activeView: SaasView;
  /** The cloud of the open screen, so an AWS screen marks its own section. */
  activeCloud?: TabCloud;
  onNavigate: (tab: NavTab) => void;
  /** Views whose Azure capability is not effective — shown with a "locked" affordance (still clickable → guidance). */
  lockedViews?: SaasView[];
  rail?: boolean;
  /** Views the shell hides for a runtime reason (the Assistant while the organisation has it turned off). */
  hiddenViews?: readonly SaasView[];
}) {
  // hide GATE-A-deferred screens in a real build (no 404), keep them in mock demos
  const sections = withoutViews(visibleSections(role, __MOCK__, platformAdmin), hiddenViews);
  const activeSection = sectionOf(activeView, activeCloud)?.id;

  return (
    // tabIndex=0 so the scrollable nav is keyboard-scrollable (§4.5 / axe scrollable-region-focusable).
    <Box component="nav" aria-label="Primary" tabIndex={0} h="100%" style={{ overflowY: 'auto' }}>
      <Stack gap={rail ? 6 : 2} align={rail ? 'center' : 'stretch'} py={4}>
        {sections.map((s) => {
          const Icon = s.icon;
          const active = activeSection === s.id;
          // A section reads as locked only when EVERY tab it offers is locked (today: New machine, its only tab).
          const locked = s.tabs.every((t) => tabLocked(t, lockedViews));
          const open = () => onNavigate(s.tabs[0]);
          if (rail) {
            return (
              <Tooltip key={s.id} label={locked ? `${s.label} (locked)` : s.label} position="right" withArrow>
                <ActionIcon
                  size={46}
                  radius={12}
                  variant={active ? 'light' : 'subtle'}
                  color={active ? 'brand' : 'dark'}
                  aria-label={locked ? lockedName(s.label) : s.label}
                  aria-current={active ? 'page' : undefined}
                  onClick={open}
                >
                  <Icon size={22} stroke={active ? 2 : 1.6} aria-hidden />
                </ActionIcon>
              </Tooltip>
            );
          }
          return (
            <NavLink
              key={s.id}
              aria-label={locked ? lockedName(s.label) : undefined}
              // Render as a real <button>: a Mantine NavLink defaults to <a>, and an <a> WITHOUT href is not
              // keyboard-focusable/operable. As a button the entry is natively tabbable + Enter/Space-activatable
              // (§4.5). The active state is also made semantic via aria-current, not colour alone.
              component="button"
              type="button"
              aria-current={active ? 'page' : undefined}
              label={s.label}
              color="brand"
              variant="light"
              active={active}
              leftSection={<Icon size={20} stroke={active ? 2 : 1.6} aria-hidden />}
              onClick={open}
              rightSection={locked ? <Badge size="xs" color="orange" variant="light" aria-hidden>locked</Badge> : undefined}
              styles={{
                root: { borderRadius: 8, paddingTop: 10, paddingBottom: 10, width: '100%', textAlign: 'left' },
                label: { fontSize: '0.875rem', fontWeight: active ? 700 : 600 },
              }}
            />
          );
        })}
      </Stack>
    </Box>
  );
}

/**
 * The active section's tabs as a tab strip (rendered by the shell when a section has more than one visible tab). A tab
 * click calls `onNavigate(tab)` — the shell's ordinary navigation, so paths, deep links and back/forward are unchanged.
 * Each tab gets a tab panel so `aria-controls` always names an element; only the active panel holds content.
 */
export function SectionTabs({
  tabs,
  active,
  onNavigate,
  lockedViews = [],
  children,
}: {
  tabs: NavTab[];
  /** The active tab's `key`. */
  active: string;
  onNavigate: (tab: NavTab) => void;
  lockedViews?: SaasView[];
  children?: ReactNode;
}) {
  return (
    <Tabs
      value={active}
      onChange={(key) => {
        const tab = tabs.find((t) => t.key === key);
        if (tab && tab.key !== active) onNavigate(tab);
      }}
    >
      <Tabs.List mb="md" aria-label="Section pages">
        {tabs.map((t) => {
          const Icon = VIEW_ICON[t.v];
          const locked = tabLocked(t, lockedViews);
          return (
            <Tabs.Tab
              key={t.key}
              value={t.key}
              aria-label={locked ? lockedName(t.label) : undefined}
              leftSection={<Icon size={16} stroke={1.8} aria-hidden />}
              rightSection={locked ? <Badge size="xs" color="orange" variant="light" aria-hidden>locked</Badge> : undefined}
              fw={t.key === active ? 700 : 500}
            >
              {t.label}
            </Tabs.Tab>
          );
        })}
      </Tabs.List>
      {tabs.map((t) => (
        <Tabs.Panel key={t.key} value={t.key}>{t.key === active ? children : null}</Tabs.Panel>
      ))}
    </Tabs>
  );
}
