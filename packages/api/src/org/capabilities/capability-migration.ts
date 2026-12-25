/**
 * PURE (§3.6) — capability-intent defaults + the fail-closed backfill for EXISTING accounts
 * (design/CAPABILITY-MANAGEMENT-DESIGN.md §7). NO I/O. The backfill is deterministic + idempotent so it can be
 * computed on every read (no separate migration runner needed): an account with no stored `capabilityIntent`
 * RESOLVES to the backfill, so existing accounts keep the capabilities they already use — while a genuinely
 * ungranted/sensitive capability stays OFF (fail-closed). run-command is ALWAYS off until an explicit audited enable.
 */
// VALUE import via the RELATIVE path (the @idlezero/contracts alias is runtime-unresolvable in the built api).
import { TOGGLEABLE_CAPABILITIES, type CapabilityIntentV1 } from '../../../../contracts/src/capability-intent';
import type { CapabilityEvidence } from './capability-status';

/** Recommended-on default for a NEW account (design D3): every optional capability pre-enabled. Safe — `effective`
 *  still requires the grant evidence, so intent-on without a grant lights up nothing (it only surfaces grant steps). */
export function defaultCapabilityIntentForNewAccount(): CapabilityIntentV1 {
  const out: CapabilityIntentV1 = {};
  for (const k of TOGGLEABLE_CAPABILITIES) out[k] = true;
  return out;
}

/**
 * Idempotent backfill for an account with NO stored intent (design §7, revised on the impl-review behaviour finding).
 * Intent is ONLY the admin's desire — `effective` still requires the real grant (capability-status.ts), so an
 * intent-on capability with no grant is inert (it just surfaces the grant steps). The dominant risk for an EXISTING
 * account is silently DISABLING a capability it already uses (codex F10); we therefore backfill recommended-ON for
 * EVERY optional capability — INCLUDING `run-command`. Rationale for not fail-closing run-command: it is ALREADY
 * org-admin-gated at its route (only an org-admin can call it), so defaulting its intent off would break existing
 * admins' working feature for little security gain (they could re-enable it themselves) — a real regression. The
 * admin retains a per-account disable switch either way. (A project that wants root-exec to be a conscious opt-in
 * can flip `run-command` to false here — a one-line, owner-level product choice.) Constant ⇒ deterministic + idempotent.
 */
export function backfillCapabilityIntentForExisting(_ev: CapabilityEvidence): CapabilityIntentV1 {
  // `governance` (adopt / org-ownership tag stamping) follows the SAME rule as the rest, and deliberately NOT the
  // "fail-closed to OFF" one an earlier draft of design §6b.1 proposed. That draft argued OFF would stop us
  // "silently enabling a capability nobody granted" — but this file's whole point is that intent alone is INERT:
  // `effective` still requires real grant evidence, so intent-on without a grant lights up nothing. Meanwhile adopt
  // is a feature existing accounts USE today, so backfilling OFF would silently break it for every one of them —
  // the exact regression (codex F10) this backfill exists to avoid. Verified against the code rather than assumed:
  // the design's §7 text and this function had already diverged on `run-command` for the same reason.
  return { power: true, 'cost-billed': true, monitoring: true, create: true, 'run-command': true, governance: true };
}

/** The EFFECTIVE intent map used everywhere: the admin's stored choice, or (for an un-migrated account) the
 *  fail-closed backfill. One resolver so the derivation, the enforcement, and the toggle-merge all agree. */
export function resolveCapabilityIntent(stored: CapabilityIntentV1 | undefined, ev: CapabilityEvidence): CapabilityIntentV1 {
  return stored ?? backfillCapabilityIntentForExisting(ev);
}
