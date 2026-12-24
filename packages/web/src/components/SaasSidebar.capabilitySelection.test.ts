/**
 * WHOSE capabilities lock a nav item — the owner's decision-list row 18, pinned as a product rule.
 */
// Imported EXPLICITLY, like every other test here: relying on vitest globals type-checks locally (dev
// dependencies present) but FAILS the production image build. That mismatch silently blocked every web image
// rebuild from 2026-07-28 until 2026-08-09 — the UI could not be updated at all, and nothing said so.
import { describe, expect, it } from 'vitest';
import { effectiveCapabilitiesFor, lockedNavViews } from './SaasSidebar';

const CAN = [{ key: 'create', effective: true }];
const CANNOT = [{ key: 'create', effective: false }];
const IDS = ['acct-can', 'acct-cannot'];

describe('effectiveCapabilitiesFor — the ACTIVE selected account decides', () => {
  it('uses the SELECTED account, not the union — the whole point of the change', () => {
    // Union behaviour would leave `create` effective here because the OTHER account can; the user would then reach
    // the Create screen and fail there instead of seeing it locked.
    expect(effectiveCapabilitiesFor(IDS, [CAN, CANNOT], 'acct-cannot').has('create')).toBe(false);
    expect(lockedNavViews(effectiveCapabilitiesFor(IDS, [CAN, CANNOT], 'acct-cannot'))).toContain('create');
  });

  it('unlocks when the selected account CAN, even though another cannot', () => {
    expect(effectiveCapabilitiesFor(IDS, [CAN, CANNOT], 'acct-can').has('create')).toBe(true);
    expect(lockedNavViews(effectiveCapabilitiesFor(IDS, [CAN, CANNOT], 'acct-can'))).not.toContain('create');
  });

  it('falls back to the UNION when nothing is selected — a user with good accounts must not face a bare lock', () => {
    expect(effectiveCapabilitiesFor(IDS, [CAN, CANNOT], null).has('create')).toBe(true);
    expect(effectiveCapabilitiesFor(IDS, [CAN, CANNOT], undefined).has('create')).toBe(true);
  });

  it('falls back to the UNION when the selection matches no account — a stale id must not silently lock', () => {
    // A deep link can carry an id for an account that has since been removed.
    expect(effectiveCapabilitiesFor(IDS, [CAN, CANNOT], 'acct-deleted').has('create')).toBe(true);
  });

  it('locks when the selected account has NO capability rows at all', () => {
    expect(effectiveCapabilitiesFor(IDS, [CAN, []], 'acct-cannot').has('create')).toBe(false);
  });

  it('is total over an empty fleet — no accounts means nothing effective, and no crash', () => {
    expect([...effectiveCapabilitiesFor([], [], null)]).toEqual([]);
  });
});
