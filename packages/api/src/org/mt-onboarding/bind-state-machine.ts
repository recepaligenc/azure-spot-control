/**
 * PURE domain (§3.6) — the onboarding-bind state machine (design §6). No I/O.
 *
 * The onboarding world is multi-step across a trust boundary (vendor mints a bind → customer applies IaC → vendor
 * registers + verifies) and at-least-once on every callback. The bind is a MIRROR of the cloud truth; this FSM
 * pins the legal transitions so a crash leaves a recorded intermediate state the next `complete`/sweeper can
 * reconcile, and an illegal jump (e.g. completing an `expired` bind) is rejected loudly — never silently advanced.
 *
 * States (design §2):
 *   pending         → bind created, customer has NOT applied the IaC yet
 *   installed       → customer applied; vendor located the identity; about to verify
 *   verified        → permission check passed at the requested tier (TERMINAL-usable)
 *   needs-attention → a PARTIAL install (insufficient perms) OR a conformance/excess finding; awaiting EXPLICIT
 *                     org-admin acceptance — NO silent auto-downgrade (design §6 codex MED-7) (re-entrant)
 *   failed          → a hard rejection (account mismatch / cross-org / id grammar) (TERMINAL)
 *   expired         → the bind TTL elapsed before completion (TERMINAL — closes the replay window, A3)
 */
import type { BindState } from '../../../../contracts/src/m7-onboarding';

/** The legal forward transitions. A transition NOT listed here is illegal (rejected by `canTransition`). */
const LEGAL: Record<BindState, readonly BindState[]> = {
  pending: ['installed', 'expired', 'failed'],
  installed: ['verified', 'needs-attention', 'failed'],
  // needs-attention can be ACCEPTED (→ verified) or re-completed (→ installed for a re-check) — never silent
  'needs-attention': ['verified', 'installed', 'failed'],
  verified: ['needs-attention'], // a later re-check can drop a verified account back to needs-attention (revoked perms)
  failed: [], // terminal
  expired: [], // terminal — a stale bind can NEVER complete (A3)
};

export const TERMINAL_BIND_STATES: readonly BindState[] = ['verified', 'failed', 'expired'];

/** True iff the bind may move `from → to` (the legal-transition predicate). A self-transition is NOT legal. */
export function canTransition(from: BindState, to: BindState): boolean {
  return LEGAL[from].includes(to);
}

/** True iff the bind can still be COMPLETED (only `pending`/`installed`/`needs-attention` accept a complete call). */
export function isCompletable(state: BindState, now: number, expiresAtMs: number): boolean {
  if (now >= expiresAtMs) return false; // TTL elapsed — a stale bind is never completable (A3)
  return state === 'pending' || state === 'installed' || state === 'needs-attention';
}

/** True iff the bind has reached a terminal state (no further transitions). */
export function isTerminal(state: BindState): boolean {
  return TERMINAL_BIND_STATES.includes(state);
}
