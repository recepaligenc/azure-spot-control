/**
 * §2 core-3 (durable-data integrity) — the capability-intent backfill MUST be deterministic, idempotent, and
 * FAIL-CLOSED on representative EXISTING account shapes (not just a fresh account), so a rollout never silently
 * enables a capability nor drops one an account already used (design §7).
 */
import { TOGGLEABLE_CAPABILITIES } from '../../../../contracts/src/capability-intent';
import {
  defaultCapabilityIntentForNewAccount,
  backfillCapabilityIntentForExisting,
  resolveCapabilityIntent,
} from './capability-migration';
import type { CapabilityEvidence } from './capability-status';

const now = new Date();
const ev = (o: Partial<CapabilityEvidence> = {}): CapabilityEvidence => ({ ...o });

describe('capability-intent backfill (core-3, fail-closed)', () => {
  it('a NEW account is recommended-on (every optional capability true)', () => {
    // DERIVED from TOGGLEABLE_CAPABILITIES, not a literal shape. A literal had to be hand-edited every time a
    // capability was added (three tests broke when `governance` landed), and — worse — it could not fail for the
    // case that matters: a capability MISSING from the backfill. This asserts the property instead.
    const intent = defaultCapabilityIntentForNewAccount();
    expect(Object.keys(intent).sort()).toEqual([...TOGGLEABLE_CAPABILITIES].sort());
    for (const k of TOGGLEABLE_CAPABILITIES) expect(intent[k]).toBe(true);
  });

  it('an existing account backfills recommended-on for EVERY optional capability (never silently DISABLE working behavior)', () => {
    // Constant by design: intent is only the admin desire; `effective` still gates on the real grant, so an
    // ungranted capability stays inert. Preserving on avoids silently disabling a capability the account already used.
    // run-command is included (it is already org-admin-gated at its route — see the backfill rationale).
    {
      const intent = backfillCapabilityIntentForExisting(ev({ lastRoleOkAt: now }));
      expect(Object.keys(intent).sort()).toEqual([...TOGGLEABLE_CAPABILITIES].sort()); // every capability, none missed
      for (const k of TOGGLEABLE_CAPABILITIES) expect(intent[k]).toBe(true);
    }
  });

  it('a never-probed existing account still backfills the same (effective gates on grant, not intent)', () => {
    // Every optional capability is intent-on but NOT effective without a grant — so nothing ungranted silently activates.
    {
      const intent = backfillCapabilityIntentForExisting(ev());
      expect(Object.keys(intent).sort()).toEqual([...TOGGLEABLE_CAPABILITIES].sort()); // every capability, none missed
      for (const k of TOGGLEABLE_CAPABILITIES) expect(intent[k]).toBe(true);
    }
  });

  it('is IDEMPOTENT + deterministic (constant regardless of evidence)', () => {
    expect(backfillCapabilityIntentForExisting(ev({ lastRoleOkAt: now, lastCostOkAt: now }))).toEqual(
      backfillCapabilityIntentForExisting(ev()),
    );
  });

  it('resolveCapabilityIntent: a STORED map wins verbatim; an absent map falls back to the backfill', () => {
    const stored = { power: false, create: true };
    expect(resolveCapabilityIntent(stored, ev({ lastRoleOkAt: now }))).toBe(stored); // stored wins verbatim
    expect(resolveCapabilityIntent(undefined, ev())).toEqual(backfillCapabilityIntentForExisting(ev()));
  });
});
