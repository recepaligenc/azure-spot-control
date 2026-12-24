import { describe, expect, it } from 'vitest';
import { ROUTED_VIEWS, canonicalUrl, parseLocation, viewToPath } from './routes';

describe('routes — pure path↔view mapping (owner ask: real paths, not ?view=)', () => {
  it('round-trips every routed view', () => {
    for (const v of ROUTED_VIEWS) {
      expect(parseLocation(viewToPath(v), '').view).toBe(v);
    }
  });

  it('overview is home ("/"), the boxes list is "/boxes", settings/ssh is a sub-path', () => {
    expect(viewToPath('overview')).toBe('/');
    expect(parseLocation('/', '')).toEqual({ view: 'overview', settingsTab: 'policies', entityId: null, legacy: false });
    expect(viewToPath('boxes')).toBe('/boxes');
    expect(parseLocation('/boxes', '')).toEqual({ view: 'boxes', settingsTab: 'policies', entityId: null, legacy: false });
    expect(viewToPath('settings', 'ssh')).toBe('/settings/ssh');
    expect(parseLocation('/settings/ssh', '')).toEqual({ view: 'settings', settingsTab: 'ssh', entityId: null, legacy: false });
    expect(parseLocation('/settings', '')).toEqual({ view: 'settings', settingsTab: 'policies', entityId: null, legacy: false });
  });

  it('LEGACY ?view= links still resolve (old bookmarks) and are flagged for canonicalization', () => {
    expect(parseLocation('/', '?view=activity')).toEqual({ view: 'activity', settingsTab: 'policies', entityId: null, legacy: true });
    expect(parseLocation('/', '?view=settings&tab=ssh')).toEqual({ view: 'settings', settingsTab: 'ssh', entityId: null, legacy: true });
    // the old AWS machine list ('/?cloud=aws', from when boxes was home) lands on the boxes view and is canonicalized
    expect(parseLocation('/', '?cloud=aws')).toEqual({ view: 'boxes', settingsTab: 'policies', entityId: null, legacy: true });
    // the old Kept disks anchor ('/#kept-disks') also lands on the boxes list, hash kept by the canonical rewrite
    expect(parseLocation('/', '', '#kept-disks')).toEqual({ view: 'boxes', settingsTab: 'policies', entityId: null, legacy: true });
    expect(canonicalUrl(new URL('https://x.dev/#kept-disks'), 'boxes').href).toBe('https://x.dev/boxes#kept-disks');
    const u = canonicalUrl(new URL('https://x.dev/?cloud=aws'), 'boxes');
    expect(`${u.pathname}${u.search}`).toBe('/boxes?cloud=aws');
  });

  it('DEEP-LINK: an entity view carries its selected id in the path (/accounts/<id>, /boxes/<id>) and round-trips', () => {
    // build
    expect(viewToPath('accounts', 'policies', 'acc-123')).toBe('/accounts/acc-123');
    expect(viewToPath('boxes', 'policies', 'vm-9')).toBe('/boxes/vm-9');
    // parse
    expect(parseLocation('/accounts/acc-123', '')).toEqual({ view: 'accounts', settingsTab: 'policies', entityId: 'acc-123', legacy: false });
    expect(parseLocation('/boxes/vm-9', '')).toEqual({ view: 'boxes', settingsTab: 'policies', entityId: 'vm-9', legacy: false });
    // permissions is entity-routed too (owner ask 2026-07-25: the per-account view lives in the URL)
    expect(viewToPath('permissions', 'policies', 'acc-9')).toBe('/permissions/acc-9');
    expect(parseLocation('/permissions/acc-9', '')).toEqual({ view: 'permissions', settingsTab: 'policies', entityId: 'acc-9', legacy: false });
    // round-trip (both directions)
    for (const [view, id] of [['accounts', 'a1'], ['boxes', 'b2'], ['permissions', 'p3']] as const) {
      const parsed = parseLocation(viewToPath(view, 'policies', id), '');
      expect(parsed.view).toBe(view);
      expect(parsed.entityId).toBe(id);
    }
    // an id with URL-unsafe chars is encoded on write + decoded on read (opaque round-trip)
    const weird = 'sub/rg name';
    expect(parseLocation(viewToPath('accounts', 'policies', weird), '').entityId).toBe(weird);
  });

  it('DEEP-LINK: entity routing is SCOPED — only entity views get two-segment detail; others still fall home', () => {
    // accounts/boxes are entity-routed; activity is NOT → /activity/extra stays null (unchanged behavior)
    expect(parseLocation('/activity/extra', '').view).toBeNull();
    expect(parseLocation('/accounts/x', '').view).toBe('accounts');
    // a bare entity view (no id) is still the list, entityId null
    expect(parseLocation('/accounts', '')).toEqual({ view: 'accounts', settingsTab: 'policies', entityId: null, legacy: false });
    // canonicalUrl carries the entity segment
    expect(canonicalUrl(new URL('https://x.dev/accounts'), 'accounts', 'policies', 'acc-7').pathname).toBe('/accounts/acc-7');
  });

  it('unknown paths and garbage fall back safely (null → shell goes home; never a crash)', () => {
    expect(parseLocation('/nope', '').view).toBeNull();
    expect(parseLocation('/activity/extra', '').view).toBeNull();
    expect(parseLocation('/', '?view=hack').view).toBe('overview');
    expect(parseLocation('//activity//', '').view).toBe('activity'); // slash noise tolerated
  });

  it('Stripe return URLs (/billing/success|cancel) land on the billing screen, never home', () => {
    expect(parseLocation('/billing/success', '').view).toBe('billing');
    expect(parseLocation('/billing/cancel', '').view).toBe('billing');
  });

  it('canonicalUrl writes the path and strips the routing params but keeps others (e.g. ?upgraded=)', () => {
    const u = canonicalUrl(new URL('https://x.dev/?view=billing&upgraded=professional'), 'billing');
    expect(u.pathname).toBe('/billing');
    expect(u.searchParams.get('view')).toBeNull();
    expect(u.searchParams.get('upgraded')).toBe('professional');
  });
});
