/**
 * PURE — how a capability's evidence AGE is rendered, so a stale tick can never read as a fresh one.
 *
 * THE RULE THIS IMPLEMENTS (repo CLAUDE.md, verification/health UI, owner rule 2026-07-04): a verdict may claim
 * only the evidence that produced it, and **a dependent check's old ✓ never renders as fresh** — while its parent
 * is failing it reads "unknowable — last verified <t>, NOT re-verified".
 *
 * THE FAILURE IT PREVENTS is specific and quiet. The permissions table renders a green badge from `grantState`
 * alone. Two accounts can both show "granted" while one was proven minutes ago and the other seven days ago and is
 * about to age out — and if the customer revoked our access yesterday, the second badge is simply wrong. The badge
 * cannot tell you that, because a colour has no tense. The age is the part an operator needs and the only part the
 * current surface omits.
 */
import { CAP_EVIDENCE_MAX_AGE_MS_DEFAULT } from '@idlezero/contracts';

export type FreshnessTone = 'fresh' | 'ageing' | 'stale' | 'unknown';

export interface FreshnessLabel {
  tone: FreshnessTone;
  /** Short text for the row. Always says WHEN, never just "verified". */
  text: string;
  /** True when the evidence is old enough that the badge beside it must not be read as a live fact. */
  qualifiesBadge: boolean;
}

/** Ageing starts at three quarters of the retention window — early enough to act, late enough not to nag. */
const AGEING_FRACTION = 0.75;

const rel = (ms: number): string => {
  const mins = Math.floor(ms / 60_000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
};

/**
 * Describe the age of a capability's last successful evidence.
 *
 * `probeHealth` is DELIBERATELY part of this: a currently-FAILING probe means the retained ✓ is exactly the stale
 * tick the rule is about, so it is qualified even while still inside the window. That is the "unknowable — last
 * verified <t>, NOT re-verified" case, and collapsing it into a plain "verified 2h ago" is the whole defect.
 */
export function capabilityFreshness(
  lastSuccessAt: string | null | undefined,
  probeHealth: 'ok' | 'failing' | 'unprobeable',
  now: number = Date.now(),
  maxAgeMs: number = CAP_EVIDENCE_MAX_AGE_MS_DEFAULT,
  basis: 'verified' | 'declaration' | 'legacy' | 'partial' = 'verified',
): FreshnessLabel {
  if (!lastSuccessAt) {
    // No evidence at all is NOT "stale" — it is a different thing, and saying "never verified" is the honest form.
    return { tone: 'unknown', text: 'never verified', qualifiesBadge: true };
  }
  const at = Date.parse(lastSuccessAt);
  if (!Number.isFinite(at)) {
    // An unparseable timestamp must not silently render as recent; unknown age is qualified, never assumed fresh.
    return { tone: 'unknown', text: 'last verified at an unreadable time', qualifiesBadge: true };
  }
  const age = Math.max(0, now - at);
  const when = rel(age);

  if (at > now) return { tone: 'unknown', text: 'evidence time is in the future — re-verify', qualifiesBadge: true };
  if (basis === 'declaration') return { tone: age > maxAgeMs ? 'stale' : 'unknown', text: `declared ${when} — not verified`, qualifiesBadge: true };
  if (basis === 'legacy') return { tone: 'unknown', text: `unscoped evidence ${when} — re-verify`, qualifiesBadge: true };
  if (basis === 'partial') return { tone: age > maxAgeMs ? 'stale' : 'unknown', text: `operation evidence ${when} — bundle not fully verified`, qualifiesBadge: true };

  if (probeHealth === 'failing') {
    return { tone: 'unknown', text: `unknowable — last verified ${when}, NOT re-verified`, qualifiesBadge: true };
  }
  if (age > maxAgeMs) {
    return { tone: 'stale', text: `stale — last verified ${when}`, qualifiesBadge: true };
  }
  if (age > maxAgeMs * AGEING_FRACTION) {
    return { tone: 'ageing', text: `verified ${when} — due for re-check`, qualifiesBadge: false };
  }
  return { tone: 'fresh', text: `verified ${when}`, qualifiesBadge: false };
}
