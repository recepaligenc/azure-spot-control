import type { SaasView } from '../components/SaasSidebar';

/**
 * PURE path↔view mapping — the app's route registry (owner ask 2026-07-19: real paths like /activity instead
 * of ?view=activity). No router dependency: the shell drives history itself; if the app outgrows this, a real
 * router slots in behind these functions. Typed against SaasView so a new screen without a route breaks
 * the build here (never a silent 404).
 *
 * Scheme: '/' = overview (home — the landing page of the approved Mock 2, UI redesign wave 2) · '/boxes' = the boxes list
 * (it was '/' until then; a bare '/?cloud=aws' — the old AWS machine list — still lands there) · '/<view>' for every
 * other screen · '/settings/ssh' for the SSH tab ·
 * '/<entity-view>/<id>' for a deep-linked DETAIL (owner ask 2026-07-25: a selected account/box lives in the URL,
 * so a direct link / refresh / share reopens the exact entity). Legacy '?view=x[&tab=ssh]' links are still parsed.
 */
// Record<SaasView, true> forces EXHAUSTIVENESS: a new SaasView without a route is a COMPILE error (codex).
const ROUTE_SET: Record<SaasView, true> = {
  overview: true, boxes: true, create: true, templates: true, eviction: true, governance: true, accounts: true, connector: true,
  domains: true, permissions: true, events: true, cost: true, budgets: true, financials: true,
  members: true, roles: true, billing: true, activity: true, notifications: true, assistant: true, settings: true, platform: true,
};
export const ROUTED_VIEWS: readonly SaasView[] = Object.keys(ROUTE_SET) as SaasView[];

/**
 * Former screens whose content now lives in another view: an old path (`/observe`) or legacy link (`?view=observe`) still
 * opens it. Flagged legacy, so the shell rewrites the URL to the view's own path once. UI redesign wave 5: the observe
 * screen (read-only cost of existing VMs) is part of the one Existing machines page, the `governance` view.
 */
const VIEW_ALIASES: Readonly<Record<string, SaasView>> = { observe: 'governance' };

/**
 * Views that carry a deep-linkable DETAIL entity at `/<view>/<entityId>`. EXTENSIBLE: add a view here AND wire its
 * detail selection to the shell's `entityId` (see SaasShell). accounts → the account detail; boxes → the box detail.
 * A view NOT listed here keeps the strict "two segments → unknown → home" behavior (e.g. /activity/extra is null).
 */
const ENTITY_ROUTED: Partial<Record<SaasView, true>> = { accounts: true, boxes: true, permissions: true };
export function isEntityRoutedView(v: SaasView): boolean {
  return ENTITY_ROUTED[v] === true;
}

/** The Settings screen's tabs that have a path of their own: /settings, /settings/ssh, /settings/assistant (UI-P1-003 wave 8). */
export type SettingsTab = 'policies' | 'ssh' | 'assistant';
const SETTINGS_SUB_TABS: readonly SettingsTab[] = ['ssh', 'assistant'];

export interface ParsedRoute {
  view: SaasView | null;
  settingsTab: SettingsTab;
  /** The selected detail entity id for an entity-routed view (`/<view>/<id>`), else null. */
  entityId: string | null;
  legacy: boolean;
}

export function viewToPath(view: SaasView, settingsTab: SettingsTab = 'policies', entityId?: string | null): string {
  // An entity detail wins the path shape: /accounts/<id>, /boxes/<id>. Only for entity-routed views + a real id.
  if (entityId && isEntityRoutedView(view)) return `/${view}/${encodeURIComponent(entityId)}`;
  if (view === 'overview') return '/';
  if (view === 'settings' && settingsTab !== 'policies') return `/settings/${settingsTab}`;
  return `/${view}`;
}

export function parseLocation(pathname: string, search: string, hash = ''): ParsedRoute {
  const segs = pathname.replace(/\/+$/, '').split('/').filter(Boolean);
  if (segs.length > 0) {
    const [head, sub] = segs;
    if (head === 'settings') {
      // STRICT: only /settings, /settings/ssh and /settings/assistant are real routes — /settings/anything-else falls home (codex)
      if (segs.length === 1) return { view: 'settings', settingsTab: 'policies', entityId: null, legacy: false };
      if (segs.length === 2 && (SETTINGS_SUB_TABS as readonly string[]).includes(sub)) return { view: 'settings', settingsTab: sub as SettingsTab, entityId: null, legacy: false };
      return { view: null, settingsTab: 'policies', entityId: null, legacy: false };
    }
    if (head === 'billing') return { view: 'billing', settingsTab: 'policies', entityId: null, legacy: false }; // /billing/success|cancel (Stripe return URLs) land ON the billing screen
    // Entity detail route: /<entity-view>/<id> (e.g. /accounts/<id>, /boxes/<id>) — ONLY for entity-routed views,
    // so a non-entity view's two-segment path (/activity/extra) still falls home. The id is opaque (URL-decoded).
    if ((ROUTED_VIEWS as readonly string[]).includes(head) && isEntityRoutedView(head as SaasView) && segs.length === 2) {
      const id = decodeURIComponent(sub).trim();
      return { view: head as SaasView, settingsTab: 'policies', entityId: id || null, legacy: false };
    }
    if ((ROUTED_VIEWS as readonly string[]).includes(head) && segs.length === 1) {
      return { view: head as SaasView, settingsTab: 'policies', entityId: null, legacy: false };
    }
    if (Object.hasOwn(VIEW_ALIASES, head) && segs.length === 1) {
      return { view: VIEW_ALIASES[head], settingsTab: 'policies', entityId: null, legacy: true };
    }
    return { view: null, settingsTab: 'policies', entityId: null, legacy: false }; // unknown path → shell falls back to home
  }
  // root: honor LEGACY ?view= deep links (old bookmarks/e-mails must not break)
  const params = new URLSearchParams(search);
  const v = params.get('view');
  if (v && (ROUTED_VIEWS as readonly string[]).includes(v)) {
    return { view: v as SaasView, settingsTab: params.get('tab') === 'ssh' ? 'ssh' : 'policies', entityId: null, legacy: true };
  }
  if (v && Object.hasOwn(VIEW_ALIASES, v)) return { view: VIEW_ALIASES[v], settingsTab: 'policies', entityId: null, legacy: true };
  // '/?cloud=aws' was the AWS machine list while the boxes list was home: flagged legacy, so the shell rewrites it to
  // '/boxes?cloud=aws' (canonicalUrl keeps the cloud parameter) and an old link still opens the same screen.
  if (params.get('cloud') === 'aws') return { view: 'boxes', settingsTab: 'policies', entityId: null, legacy: true };
  // '/#kept-disks' was the boxes list's Kept disks anchor while that list was home: same legacy rewrite, so the shell
  // lands on '/boxes#kept-disks' (canonicalUrl keeps the hash) instead of the overview.
  if (hash === '#kept-disks') return { view: 'boxes', settingsTab: 'policies', entityId: null, legacy: true };
  return { view: 'overview', settingsTab: 'policies', entityId: null, legacy: false };
}

/** The canonical URL for a location: the path form (incl. an entity detail segment), routing params stripped. */
export function canonicalUrl(current: URL, view: SaasView, settingsTab: SettingsTab = 'policies', entityId?: string | null): URL {
  const url = new URL(current.href);
  url.pathname = viewToPath(view, settingsTab, entityId);
  url.searchParams.delete('view');
  url.searchParams.delete('tab');
  return url;
}
