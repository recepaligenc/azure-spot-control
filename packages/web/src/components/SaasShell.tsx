import { lazy, Suspense, useEffect, useState } from 'react';
import type { AssistantActionV1 } from '@idlezero/contracts';
import { notifications } from '@mantine/notifications';
import { ActionIcon, Alert, AppShell, Box, Burger, Group, Text } from '@mantine/core';
import { useDisclosure, useMediaQuery } from '@mantine/hooks';
import {
  BELL_VIEW, SaasSidebar, SectionTabs, effectiveCapabilitiesFor, hostTabKey, lockedNavViews, normalizeRole, visibleNav,
  visibleSections, visibleWorkspaceNav, withoutViews, type NavTab, type SaasView, type TabCloud, type Workspace,
} from './SaasSidebar';
import { awsMachinesVisible } from './machines-model';
import { api } from '../api';
import { canonicalUrl, parseLocation, type SettingsTab } from '../lib/routes';
import { debugLog } from '../lib/debug';
import { IconBell } from '../icons';
import { SaasBoxes } from './SaasBoxes';
import { SaasOverview } from './SaasOverview';
import { SaasConnector } from './SaasConnector';
import { SaasEviction } from './SaasEviction';
import { SaasActivity } from './SaasActivity';
import { SaasNotifications } from './SaasNotifications';
import { SaasFinancials } from './SaasFinancials';
import { SaasMembers } from './SaasMembers';
import { SaasRoles } from './SaasRoles';
import { SaasDomains } from './SaasDomains';
const AwsCostWorkspace = lazy(() => import('./AwsCostWorkspace').then(module => ({ default: module.AwsCostWorkspace })));
const AwsVirtualMachines = lazy(() => import('./AwsVirtualMachines').then(module => ({ default: module.AwsVirtualMachines })));
import { SaasAlertsBanner } from './SaasAlertsBanner';
import { UserMenu } from './UserMenu';
import { AssistantProvider, useAssistantStatus } from './assistant/AssistantProvider';
import { AssistantDrawer, AssistantEntryButton, useAssistantNarrow } from './assistant/AssistantDrawer';
import { PAGE_TOPIC_VIEW } from './assistant/topics';
import type { BoxAssistantAction } from './SaasBoxDetail';

/**
 * The screens loaded on their first visit, outside the startup bundle (UI-F-002: the owner's warning-only startup budget,
 * QLT-P2-002, 400 KiB gzip of JS+CSS). Chosen by measured size: every screen whose own code is about 2 KB gzip or more,
 * the largest being Cloud accounts (with the connect wizards), Create and the machine detail. Overview and the Machines
 * list, the screens a session most often opens first, and the small screens (each under 2 KB gzip) stay in the startup
 * bundle. A lazy screen is fetched when it is first shown, behind the one Suspense fallback around the view switch below;
 * a failed fetch throws to the ErrorBoundary like any other render error.
 */
function loadView<M>(name: string, load: () => Promise<M>): Promise<M> {
  debugLog('shell.view.load', { view: name });
  return load();
}
const SaasAccounts = lazy(() => loadView('SaasAccounts', () => import('./SaasAccounts')).then((m) => ({ default: m.SaasAccounts })));
const SaasCost = lazy(() => loadView('SaasCost', () => import('./SaasCost')).then((m) => ({ default: m.SaasCost })));
const SaasBudgets = lazy(() => loadView('SaasBudgets', () => import('./SaasBudgets')).then((m) => ({ default: m.SaasBudgets })));
const SaasGovernance = lazy(() => loadView('SaasGovernance', () => import('./SaasGovernance')).then((m) => ({ default: m.SaasGovernance })));
const SaasPlatform = lazy(() => loadView('SaasPlatform', () => import('./SaasPlatform')).then((m) => ({ default: m.SaasPlatform })));
const SaasCreate = lazy(() => loadView('SaasCreate', () => import('./SaasCreate')).then((m) => ({ default: m.SaasCreate })));
const SaasTemplates = lazy(() => loadView('SaasTemplates', () => import('./SaasTemplates')).then((m) => ({ default: m.SaasTemplates })));
const SaasSettings = lazy(() => loadView('SaasSettings', () => import('./SaasSettings')).then((m) => ({ default: m.SaasSettings })));
const SaasPermissions = lazy(() => loadView('SaasPermissions', () => import('./SaasPermissions')).then((m) => ({ default: m.SaasPermissions })));
const SaasEventSources = lazy(() => loadView('SaasEventSources', () => import('./SaasEventSources')).then((m) => ({ default: m.SaasEventSources })));
const SaasBilling = lazy(() => loadView('SaasBilling', () => import('./SaasBilling')).then((m) => ({ default: m.SaasBilling })));
const SaasBoxDetail = lazy(() => loadView('SaasBoxDetail', () => import('./SaasBoxDetail')).then((m) => ({ default: m.SaasBoxDetail })));
const SaasAssistant = lazy(() => loadView('SaasAssistant', () => import('./SaasAssistant')).then((m) => ({ default: m.SaasAssistant })));

/**
 * The multi-tenant SaaS shell (UI redesign 2026-12, approved "Mock 2"): a blue header bar (product name, page title,
 * notifications bell, user menu), a role-dynamic sidebar (one list of sections, Azure and AWS together — no cloud
 * switch) that collapses to an icon rail on desktop, and a content area with the page title and the active section's
 * tabs. A tab is (view, cloud): every section entry, tab and the bell ends in the same `navigate(view, cloud)`, which
 * keeps the internal `workspace` and the `?cloud=aws` URL parameter in step with the chosen tab, so paths, deep links
 * and back/forward behave as before. The role is NORMALIZED at this boundary (`org-admin` → `admin`, unknown →
 * least-priv) so the org-scoped session role maps correctly (codex).
 */
const TITLES: Record<SaasView, string> = {
  overview: 'Overview', boxes: 'Boxes', create: 'Create box', templates: 'Templates', domains: 'Domains', eviction: 'Eviction & spot', governance: 'Existing VMs',
  accounts: 'Cloud accounts', connector: 'Connector health', permissions: 'Permissions', events: 'Event sources',
  cost: 'Cost & FinOps', budgets: 'Budgets', financials: 'Account financials',
  members: 'Members & invites', roles: 'Roles & RBAC', billing: 'Subscription & seats',
  activity: 'Activity log', notifications: 'Notifications', assistant: 'Assistant', settings: 'Settings & policies', platform: 'Platform console',
};

/** The desktop rail choice (collapsed to icons or labelled) is remembered per browser under this key. */
const RAIL_KEY = 'idlezero.navRail';
function readRail(): boolean {
  try {
    return window.localStorage.getItem(RAIL_KEY) === '1';
  } catch (e) {
    debugLog('nav.rail.storage-unavailable', { op: 'read', error: String(e) }); // the labelled sidebar is the default
    return false;
  }
}
function writeRail(rail: boolean): void {
  try {
    window.localStorage.setItem(RAIL_KEY, rail ? '1' : '0');
  } catch (e) {
    debugLog('nav.rail.storage-unavailable', { op: 'write', error: String(e) }); // the choice lasts this page only
  }
}

/** Route init — PATH-based (/activity, /settings/ssh), with legacy ?view= links honored (owner ask
 *  2026-07-19). An unknown path falls back home ('overview', UI redesign wave 2) — never a crash. */
const hasNavView = (groups: { items: { v: SaasView }[] }[], v: SaasView) => groups.some((g) => g.items.some((i) => i.v === v));

/**
 * The workspace a URL puts the shell in. AWS accounts are rows of the ONE Cloud accounts list since UI redesign wave 7,
 * so `/accounts?cloud=aws` (the former AWS accounts tab) stays on the Azure-side `accounts` view; the list itself reads
 * `?cloud=aws` and opens filtered to AWS.
 */
const workspaceFor = (v: SaasView | null, search: string): Workspace =>
  v !== 'accounts' && new URLSearchParams(search).get('cloud') === 'aws' ? 'aws' : 'azure';

function initialDeepLink(): ReturnType<typeof parseLocation> {
  return parseLocation(window.location.pathname, window.location.search, window.location.hash);
}

export function SaasShell({ role: backendRole, platformAdmin = false }: { role: string; platformAdmin?: boolean }) {
  const role = normalizeRole(backendRole);
  const [deepLink] = useState(initialDeepLink);
  const [view, setView] = useState<SaasView>(deepLink.view ?? 'overview');
  const [settingsTab, setSettingsTab] = useState<SettingsTab>(deepLink.settingsTab);
  const [workspace, setWorkspace] = useState<Workspace>(() => workspaceFor(deepLink.view, window.location.search));
  // REQ-BOX-TEMPLATE: the template "Start again" opened the Create form from (null = a plain Create box visit).
  const [startTemplateId, setStartTemplateId] = useState<string | null>(null);
  // The selected DETAIL entity of the current entity-routed view (a box id on 'boxes', an account id on 'accounts').
  // Lives in the URL (/boxes/<id>, /accounts/<id>) so a refresh / shared link / back-forward reopens the same entity
  // (owner ask 2026-07-25). Initialized from the deep link so a direct URL lands straight on the detail.
  const [entityId, setEntityId] = useState<string | null>(deepLink.entityId);
  // Capability-gated nav (design §7 / codex F11): a nav view is locked when its Azure capability is not effective on
  // ANY account. Best-effort + FAIL-OPEN — any fetch error leaves nothing locked (the REAL gate is always
  // server-side, §5.2), so this can never break the shell (the lesson from the @idlezero/contracts runtime crash).
  const [lockedViews, setLockedViews] = useState<SaasView[]>([]);
  // UI-P1-003 wave 8: the Assistant's status (any member may read it). While it is off — or unreadable — no entry point is
  // shown anywhere, the sidebar entry included; the server still refuses every question when it is off.
  const assistant = useAssistantStatus();
  const assistantOn = assistant.status?.enabled === true;
  const hiddenViews: SaasView[] = assistantOn ? [] : ['assistant'];
  // An action an assistant answer proposed for one machine: its detail page opens that action's normal confirm dialog.
  const [boxAction, setBoxAction] = useState<BoxAssistantAction | null>(null);
  // The lock marks the New machine entry, which the sidebar shows on AWS screens too, so it is computed whatever the
  // open screen's cloud.
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const accounts = await api.mt.accounts();
        const caps = await Promise.all(accounts.map((a) => api.mt.capabilities(a.id).catch(() => [])));
        // WHICH account decides the lock lives in the pure `effectiveCapabilitiesFor` (SaasSidebar.tsx) so the
        // product rule is testable without mounting the shell. Reads the raw `entityId` state — the view-derived
        // `activeEntityId` is computed further down and a dependency array cannot reach a const declared below it.
        const effective = effectiveCapabilitiesFor(accounts.map((a) => a.id), caps, entityId);
        if (alive) setLockedViews(lockedNavViews(effective));
      } catch {
        /* fail-open: no nav locks; server-side enforcement stands */
      }
    })();
    return () => { alive = false; };
  }, [entityId]);
  // navigating away from a screen always clears any open box detail (so it never lingers under another view)
  // — and resets the settings tab, so a plain "Settings" nav click always lands on policies.
  // `cloud` is the cloud of the chosen tab: an AWS tab puts the workspace on AWS (`?cloud=aws`), anything else — every
  // Azure tab, the bell, an in-screen link — returns it to Azure.
  const navigate = (v: SaasView, cloud: TabCloud = 'azure') => {
    // An AWS link to the accounts (the Overview's AWS problem rows) opens the one list filtered to AWS (`workspaceFor`).
    const nextWorkspace: TabCloud = v === 'accounts' ? 'azure' : cloud;
    if (nextWorkspace !== workspace) {
      debugLog('nav.cloud.change', { from: workspace, to: nextWorkspace, view: v });
      setWorkspace(nextWorkspace);
    }
    setEntityId(null); // a fresh nav to a view opens its LIST, never a stale detail from another view
    setStartTemplateId(null); // …and a plain visit to Create box is never pre-filled from an earlier template
    setSettingsTab('policies');
    setView(v);
    // persist the view as a REAL PATH so a refresh/deep link stays on the same screen (owner ask: /activity)
    const url = canonicalUrl(new URL(window.location.href), v, 'policies');
    if (cloud === 'aws') url.searchParams.set('cloud', 'aws'); else url.searchParams.delete('cloud');
    window.history.pushState({}, '', url);
  };
  // Select (or clear) the current entity-routed view's DETAIL entity, writing it into the URL (/<view>/<id>) so the
  // exact entity is shareable/refresh-safe. `null` returns to the view's list. A distinct history entry so Back closes
  // the detail (mirrors the list↔detail mental model).
  const selectEntity = (id: string | null) => {
    setEntityId(id);
    window.history.pushState({}, '', canonicalUrl(new URL(window.location.href), view, settingsTab, id));
  };
  // legacy ?view= entry → canonicalize the URL to the path form once (old bookmarks keep working)
  useEffect(() => {
    if (deepLink.legacy && deepLink.view) {
      window.history.replaceState({}, '', canonicalUrl(new URL(window.location.href), deepLink.view, deepLink.settingsTab, deepLink.entityId));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one-time canonicalization of the mount URL
  }, []);
  // back/forward re-reads the deep-link state (the URL is the source of truth for the active view)
  useEffect(() => {
    const onPop = () => {
      const dl = initialDeepLink();
      setView(dl.view ?? 'overview');
      setWorkspace(workspaceFor(dl.view ?? 'overview', window.location.search));
      setSettingsTab(dl.settingsTab);
      setEntityId(dl.entityId); // URL is the source of truth — back/forward reopens (or closes) the detail
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);
  // "Manage keys" (Create Box picker) → Settings opened on the SSH Keys tab. Both state updates batch;
  // the tab set runs AFTER navigate's reset, so the ssh tab wins — and the URL says the SAME thing
  // (?view=settings&tab=ssh), so a refresh stays on the SSH tab (codex).
  // Open one entity's DETAIL on another screen (the Overview's "Open machine" / "Open account"): a plain navigation to
  // the view, then the entity — one history entry at /<view>/<id>, the same shape a deep link or a list click gives.
  const openEntity = (v: 'boxes' | 'accounts', id: string) => {
    debugLog('nav.entity.open', { view: v, from: view });
    navigate(v);
    setEntityId(id);
    window.history.replaceState({}, '', canonicalUrl(new URL(window.location.href), v, 'policies', id));
  };
  // An AWS row of the merged Machines list opens that VM's detail in the AWS workspace: one history entry at
  // /boxes/<id>?cloud=aws (the URL shape AWS VM details have always had, so old links still open it).
  const openAwsMachine = (id: string) => {
    debugLog('nav.aws-machine.open', { from: view });
    navigate('boxes', 'aws');
    setEntityId(id);
    window.history.replaceState({}, '', canonicalUrl(new URL(window.location.href), 'boxes', 'policies', id));
  };
  const manageKeys = () => {
    navigate('settings');
    setSettingsTab('ssh');
    window.history.replaceState({}, '', canonicalUrl(new URL(window.location.href), 'settings', 'ssh')); // one history entry
  };

  // Defense-in-depth (codex): never RENDER a screen the role can't reach — not just hide its nav item. If the
  // active view isn't in the role's allowed set (e.g. the role changed while a restricted view was open), fall
  // back to `boxes` (always allowed). The real authz is still server-side per membership (§5.2).
  // visibleNav (not navForRole) so a GATE-A-deferred screen reached directly (?view=connector) in a real build also
  // falls back to boxes — the deferred screens are reachable only in mock mode (where their nav items exist).
  // Mobile-only: the drawer state the collapsed navbar needs. Above `sm` the navbar is permanent and this is
  // inert, which is why nothing here is conditioned on a media query — Mantine already does that.
  const [navOpened, { toggle: toggleNav, close: closeNav }] = useDisclosure(false);

  const workspaceNav = visibleWorkspaceNav(role, __MOCK__, workspace, platformAdmin);
  const allowed = new Set(workspaceNav.flatMap((g) => g.items.map((i) => i.v)));
  // An AWS fallback with neither AWS screen allowed lands on `accounts`, which renders only the no-access notice there.
  const awsFallback: SaasView = allowed.has('boxes') ? 'boxes' : allowed.has('cost') ? 'cost' : 'accounts';
  const safeView: SaasView = allowed.has(view) ? view : workspace === 'aws' ? awsFallback : 'boxes';
  useEffect(() => {
    if (view !== safeView) debugLog('nav.role-fallback', { from: view, to: safeView, role, workspace });
  }, [view, safeView, role, workspace]);
  // The entity id belongs to `view`; if the role gate fell `view` back to boxes, that id is for another screen —
  // ignore it so an account id never renders as a box detail (defense-in-depth for a mid-session role change).
  const activeEntityId = view === safeView ? entityId : null;
  // UI redesign wave 3: AWS virtual machines are rows of the merged Machines list, so an AWS machine-LIST link
  // (`/boxes?cloud=aws`, the older `/?cloud=aws`, an AWS VM detail's "Back to VM list") opens that list filtered to AWS:
  // the workspace returns to Azure and the cloud parameter leaves the URL. Only an AWS VM's detail keeps `?cloud=aws`.
  const awsMachineListLink = safeView === 'boxes' && workspace === 'aws' && !activeEntityId;
  useEffect(() => {
    if (!awsMachineListLink) return;
    debugLog('nav.aws-machine-list.redirect', { to: 'boxes', filter: 'aws' });
    setWorkspace('azure');
    const url = new URL(window.location.href);
    url.searchParams.delete('cloud');
    window.history.replaceState({}, '', url);
  }, [awsMachineListLink]);

  // The section layer (pure, SaasSidebar.tsx) over the same RBAC nav: one list of sections for every cloud, the
  // active tab being the open screen in the open screen's cloud — or the tab it is folded into (an AWS VM detail opens
  // under the merged Machines list, `hostTabKey`).
  const activeCloud: TabCloud = workspace === 'aws' ? 'aws' : 'azure';
  const sections = withoutViews(visibleSections(role, __MOCK__, platformAdmin), hiddenViews);
  const activeKey = hostTabKey(safeView, activeCloud);
  const activeSection = sections.find((s) => s.tabs.some((t) => t.key === activeKey));
  const activeTab = activeSection?.tabs.find((t) => t.key === activeKey);
  const tabs = activeSection?.tabs ?? [];
  // The page h1 is always the SECTION name (the approved Mock 2 `ttl(m, …)`), with the tab row below it showing which
  // tab is open; the header breadcrumb names both ("Cost / Budgets"). A screen outside every section keeps its title.
  const pageTitle = activeSection ? activeSection.label : TITLES[safeView];
  const crumb = activeSection && activeTab && !activeSection.singleView ? `${activeSection.label} / ${activeTab.label}` : pageTitle;

  // A sidebar section opens its first visible tab, in that tab's cloud. The drawer closes on selection (mobile).
  const openSection = (tab: NavTab) => {
    const section = sections.find((s) => s.tabs[0]?.key === tab.key);
    debugLog('nav.section.open', { section: section?.id ?? null, view: tab.v, cloud: tab.cloud });
    closeNav();
    navigate(tab.v, tab.cloud);
  };
  const changeTab = (tab: NavTab) => {
    debugLog('nav.tab.change', { section: activeSection?.id ?? null, from: activeTab?.key ?? safeView, to: tab.key, view: tab.v, cloud: tab.cloud });
    navigate(tab.v, tab.cloud);
  };
  const openNotifications = () => {
    debugLog('nav.bell.open', { from: safeView });
    closeNav();
    navigate(BELL_VIEW);
  };
  // An action an assistant answer proposed (UI-P1-003 wave 8). It NEVER calls a mutating route: a machine action opens
  // that machine's page, whose normal confirm dialog (or editor) does the rest; a page action is a plain navigation, and
  // only to a page the role may open (the server already checked the action against the asker's role).
  const runAssistantAction = (action: AssistantActionV1) => {
    if (action.kind === 'open-page' || action.kind === 'open-create') {
      const v: SaasView | null = action.kind === 'open-create' ? 'create' : action.page ? PAGE_TOPIC_VIEW[action.page] : null;
      if (!v || !allowed.has(v)) {
        debugLog('assistant.action.refused', { kind: action.kind, page: action.page ?? null, role });
        notifications.show({ color: 'yellow', title: 'Not available', message: 'Your role cannot open that page.' });
        return;
      }
      closeNav();
      navigate(v);
      return;
    }
    if (!action.vmId) return;
    closeNav();
    openEntity('boxes', action.vmId);
    setBoxAction({ kind: action.kind, vmId: action.vmId, nonce: Date.now() });
  };
  const narrowAssistant = useAssistantNarrow();

  // Desktop rail: the labelled sidebar (248px) collapses to an icon rail (72px). The choice is remembered; below `sm`
  // it is ignored, because there the navbar is the mobile drawer, which always shows labels.
  const [rail, setRail] = useState<boolean>(readRail);
  // Mantine's `sm` breakpoint, the navbar's own. Read on the FIRST render (no SSR here), so a remembered rail does not
  // first draw the labelled sidebar and then animate it shut on every page load.
  const isDesktop = useMediaQuery('(min-width: 48em)', undefined, { getInitialValueInEffect: false });
  const railActive = rail && isDesktop === true;
  const toggleRail = () => {
    const next = !rail;
    debugLog('nav.rail.toggle', { rail: next });
    setRail(next);
    writeRail(next);
  };
  // Notifications is an Azure-side view with no AWS variant; the bell shows whenever the role may open it.
  const showBell = visibleNav(role, __MOCK__, platformAdmin).some((g) => g.items.some((i) => i.v === BELL_VIEW));

  /* ── THE NAVBAR MUST BE TOLD TO COLLAPSE, not merely given a breakpoint (fixed 2026-08-25).
           `breakpoint: 'sm'` alone says WHERE the navbar switches to mobile mode; without `collapsed`, Mantine then
           renders it full-width and ALWAYS OPEN. At 400px that meant the navigation filled the whole viewport and
           the page content began a full screen-height below it: tapping a nav item highlighted it and appeared to do
           nothing. The intent to collapse was already declared here — only its other half was missing, which is why
           this is a correction rather than a change of navigation model.

           Found by an eyes-on capture that could not click through at 400px (62 retries, the nav intercepting
           pointer events), NOT by the kept visual harness — which passes narrow because it asserts render, overflow
           and a11y, and never clicks. ── */
  const content = (
    <Suspense fallback={<Text role="status" size="sm" c="dimmed">Loading {pageTitle}…</Text>}>
        {safeView === 'overview' ? (
          <SaasOverview
            role={role}
            // A screen in the AWS cloud is checked against the AWS nav (the Overview itself is always Azure-side).
            // The AWS accounts are the one Cloud accounts list (wave 7), so they follow the `accounts` view's own roles.
            canOpen={(v, cloud) => (cloud === 'aws' && v !== 'accounts' ? hasNavView(visibleWorkspaceNav(role, __MOCK__, 'aws', platformAdmin), v) : allowed.has(v))}
            onOpenBox={(id) => openEntity('boxes', id)}
            onOpenAccount={(id) => openEntity('accounts', id)}
            onOpenView={(v, cloud) => navigate(v, cloud)}
          />
        ) : safeView === 'boxes' ? (
          workspace === 'aws' && activeEntityId ? <Suspense fallback={<Text role="status">Loading AWS VMs…</Text>}><AwsVirtualMachines detailId={activeEntityId} onSelect={selectEntity} canOperate={role === 'admin' || role === 'operator'} canResolve={role === 'admin'} /></Suspense> : activeEntityId
            ? <SaasBoxDetail vmId={activeEntityId} role={role} onBack={() => selectEntity(null)}
              assistantAction={boxAction?.vmId === activeEntityId ? boxAction : null} onAssistantActionDone={() => setBoxAction(null)}
              // Only a user who can open Domains (role + a build where it is not deferred) gets the link — never a dead link.
              onOpenDomains={allowed.has('domains') ? () => navigate('domains') : undefined} />
            // The merged Machines list (Azure + AWS). Opened from an AWS link, it starts filtered to AWS (see the redirect above).
            : <SaasBoxes role={role} onSelect={selectEntity} withAws={awsMachinesVisible(role, __MOCK__)} onOpenAws={openAwsMachine} initialFilter={workspace === 'aws' ? 'aws' : undefined} />
        ) : safeView === 'connector' ? (
          <SaasConnector />
        ) : safeView === 'eviction' ? (
          <SaasEviction />
        ) : safeView === 'accounts' ? (
          workspace === 'aws'
            ? <Alert color="yellow">Your workspace role does not have access to cloud accounts.</Alert>
            : <SaasAccounts role={role} detailId={activeEntityId} onDetailId={selectEntity} />
        ) : safeView === 'activity' ? (
          <SaasActivity />
        ) : safeView === 'notifications' ? (
          <SaasNotifications />
        ) : safeView === 'cost' ? (
          <>{workspace === 'aws' ? <Suspense fallback={<Text role="status">Loading saved AWS costs…</Text>}><AwsCostWorkspace canManage={role === 'admin'} canQuery={role === 'admin' || role === 'finops'} /></Suspense> : <SaasCost role={role} />}</>
        ) : safeView === 'budgets' ? (
          <SaasBudgets role={role} />
        ) : safeView === 'financials' ? (
          <SaasFinancials />
        ) : safeView === 'governance' ? (
          <SaasGovernance role={role} onNavigate={(v) => navigate(v as SaasView)} />
        ) : safeView === 'members' ? (
          <SaasMembers role={role} />
        ) : safeView === 'roles' ? (
          <SaasRoles />
        ) : safeView === 'platform' ? (
          <SaasPlatform />
        ) : safeView === 'templates' ? (
          <SaasTemplates role={role} onStartAgain={(id) => { navigate('create'); setStartTemplateId(id); }} onOpenBoxes={() => navigate('boxes')} />
        ) : safeView === 'create' ? (
          <SaasCreate key={startTemplateId ?? 'plain'} role={role} templateId={startTemplateId} onManageKeys={manageKeys} onUpgrade={() => navigate('billing')}
            onStartTemplate={(id) => setStartTemplateId(id)} onOpenTemplates={() => navigate('templates')} />
        ) : safeView === 'domains' ? (
          <SaasDomains />
        ) : safeView === 'settings' ? (
          <SaasSettings role={role} initialTab={settingsTab} key={settingsTab} />
        ) : safeView === 'permissions' ? (
          <SaasPermissions selectedAccountId={activeEntityId} onSelectAccount={selectEntity} />
        ) : safeView === 'events' ? (
          <SaasEventSources role={role} />
        ) : safeView === 'assistant' ? (
          <SaasAssistant role={role} />
        ) : safeView === 'billing' ? (
          <SaasBilling role={role} onContinueCreate={() => navigate('create')} />
        ) : (
          <Box c="dimmed">
            <Text size="sm">This screen is designed in the mock (design/saas-mockups.html) and builds next, behind this shell.</Text>
          </Box>
        )}
    </Suspense>
  );

  return (
    <AssistantProvider
      status={assistant.status}
      refreshStatus={assistant.refresh}
      setUsage={assistant.setUsage}
      view={safeView}
      entityId={activeEntityId}
      workspace={workspace}
      onNavigate={(v) => { closeNav(); navigate(v); }}
      onAction={runAssistantAction}
    >
    {/* The page behind the narrow (full-screen, modal) assistant is made inert through this marker. */}
    <Box data-assistant-inert-root>
    <AppShell
      header={{ height: 58 }}
      navbar={{ width: railActive ? 72 : 248, breakpoint: 'sm', collapsed: { mobile: !navOpened } }}
      padding="md"
    >
      {/* The blue header bar (brand shade 5, white text 4.94:1). The focus ring inside it is WHITE: Mantine draws it in
          the primary filled colour, which is blue-on-blue here, so the variable is re-pointed for this bar only. */}
      <AppShell.Header
        bg="brand.5"
        c="white"
        withBorder={false}
        style={{ boxShadow: '0 4px 8px rgba(0, 0, 0, 0.075)', ['--mantine-primary-color-filled' as string]: '#ffffff' }}
      >
        {/* One row at every width: a long page name used to wrap the header and push the user menu onto a second
            line on a phone (eyes-on, 2026-09-19). The name truncates instead — it is repeated as the page heading. */}
        <Group h="100%" px="md" gap="sm" wrap="nowrap">
          <Burger
            opened={navOpened}
            onClick={toggleNav}
            hiddenFrom="sm"
            size="sm"
            color="white"
            aria-label={navOpened ? 'Close navigation' : 'Open navigation'}
          />
          <Burger
            opened={false}
            onClick={toggleRail}
            visibleFrom="sm"
            size="sm"
            color="white"
            aria-label={rail ? 'Expand sidebar' : 'Collapse sidebar to icons'}
          />
          <Text fw={800} fz={{ base: 'sm', sm: 'lg' }} style={{ whiteSpace: 'nowrap' }}>IdleZero</Text>
          <Text size="sm" fw={600} truncate="end" style={{ minWidth: 0 }}>/ {crumb}</Text>
          <Group ml="auto" gap={6} wrap="nowrap" style={{ flexShrink: 0 }}>
            <AssistantEntryButton placement="top-bar" />
            {showBell ? (
              <ActionIcon
                variant="subtle"
                color="white"
                size={36}
                radius={8}
                aria-label="Notifications"
                aria-current={safeView === BELL_VIEW ? 'page' : undefined}
                onClick={openNotifications}
                style={{ background: 'rgba(255, 255, 255, 0.14)' }}
              >
                <IconBell size={20} stroke={1.8} aria-hidden />
              </ActionIcon>
            ) : null}
            <UserMenu />
          </Group>
        </Group>
      </AppShell.Header>

      <AppShell.Navbar p="xs">
        {/* Closing on selection is not a flourish: on a phone the drawer covers the page, so leaving it open
            means the destination the customer just chose is still hidden behind it. */}
        <SaasSidebar
          role={role}
          platformAdmin={platformAdmin}
          activeView={safeView}
          activeCloud={activeCloud}
          onNavigate={openSection}
          lockedViews={lockedViews}
          rail={railActive}
          hiddenViews={hiddenViews}
        />
      </AppShell.Navbar>

      <AppShell.Main>
        {/* Content is capped at 1,440px and centred (BUILD-PLAN layout rule: no content row wider at 1920px). */}
        <Box maw={1440} mx="auto" pb={assistantOn && narrowAssistant ? 72 : undefined}>
          {/* Proactive org alerts, CROSS-PAGE: rendered above the view switch so they surface on every screen.
              Renders nothing when the org is healthy (quiet). Any member sees the org's own operational alerts. */}
          <SaasAlertsBanner />
          <Text component="h1" fw={700} fz="xl" mt={0} mb="sm">{pageTitle}</Text>
          {tabs.length > 1 && activeTab
            ? <SectionTabs tabs={tabs} active={activeTab.key} onNavigate={changeTab} lockedViews={lockedViews}>{content}</SectionTabs>
            : content}
        </Box>
        <AssistantEntryButton placement="fab" />
      </AppShell.Main>
    </AppShell>
    </Box>
    <AssistantDrawer />
    </AssistantProvider>
  );
}
