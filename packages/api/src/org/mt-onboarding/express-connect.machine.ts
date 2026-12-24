/**
 * PURE (§3.6) — the express-connect state machine. No I/O, no Azure, no Nest.
 *
 * This is the buildable core of the flow the owner approved on 2026-07-27 (EXPRESS=YES · DISCOVERY=YES ·
 * APP=SHARED · DEFAULT=IAC · ROLE=OURS · TIERS=ALL · GCP=YES-LATER). The live ARM calls stay MOCKED and
 * owner-gated; what can be built and proven without them is exactly this: which events may move an attempt, and
 * which may not.
 *
 * WHY A MACHINE RATHER THAN FLAGS. The flow has two OAuth exchanges usually performed by different people
 * (design §2.0/§2.1), so "consented" and "granted" are not two booleans on one object — they are an order, and the
 * gap between them is a state a customer sits in. Modelling it as flags is what produces the dead end §5.5
 * forbids: a wizard that has consent, lacks the grant, and shows an error.
 *
 * TOTALITY IS THE POINT. `applyExpressEvent` is exhaustive over (state × event) and REFUSES anything it does not
 * recognise, returning the unchanged state with a reason. A machine that silently ignores an impossible event is
 * how an attempt ends up in a state nobody can explain.
 */
import { EXPRESS_TERMINAL_STATES } from '../../../../contracts/src/m7-express-connect';
import type {
  ExpressConnectState,
  ExpressFailureReason,
  ExpressGrantEvidenceV1,
} from '../../../../contracts/src/m7-express-connect';

/** What can happen to an attempt. Named for the real-world act, not the code path that observes it. */
export type ExpressEvent =
  | { kind: 'start' }
  /** The tenant admin consented — our app now has a service principal in their tenant. NOT a grant. */
  | { kind: 'consent-granted'; signerCanAssignRoles: boolean }
  | { kind: 'consent-declined' }
  /** A signer with `roleAssignments/write` picked up the handoff link. */
  | { kind: 'admin-resumed' }
  /** The role assignment landed. Carries the evidence, because a grant with no evidence is unverifiable. */
  | { kind: 'grant-succeeded'; evidence: ExpressGrantEvidenceV1 }
  | { kind: 'grant-failed'; reason: ExpressFailureReason }
  /** The customer walked away, or the resumable link expired. */
  | { kind: 'abandoned'; reason: 'expired' | 'user-abandoned' };

export interface ExpressTransition {
  state: ExpressConnectState;
  /** Set when the transition produced a terminal failure. */
  failureReason: ExpressFailureReason | null;
  /** Set on success. */
  evidence: ExpressGrantEvidenceV1 | null;
  /** True when a handoff link must exist for the customer to make progress. */
  needsHandoff: boolean;
  /** Present when the event was REFUSED — the state is unchanged and this says why. */
  refused: string | null;
}

const stay = (state: ExpressConnectState, refused: string): ExpressTransition =>
  ({ state, failureReason: null, evidence: null, needsHandoff: false, refused });

const move = (
  state: ExpressConnectState,
  over: Partial<Omit<ExpressTransition, 'state' | 'refused'>> = {},
): ExpressTransition =>
  ({ state, failureReason: null, evidence: null, needsHandoff: false, refused: null, ...over });

/**
 * Apply one event. TOTAL over the state space: every (state, event) pair either moves or is refused with a reason.
 *
 * The rules worth stating, because each prevents a specific bad outcome:
 *  - A TERMINAL attempt accepts nothing. Re-granting into a `granted` attempt would overwrite evidence with a
 *    second assignment's, and "resuming" an abandoned one would let an expired link act.
 *  - `consent-granted` splits on `signerCanAssignRoles`. That single boolean is the two-administrator problem
 *    (§2.1): the same event lands in `granting` for one customer and in a WAIT for another, and guessing wrong
 *    produces either a dead end or a grant attempt that was always going to fail.
 *  - A grant may only succeed from a state where a grant was actually in flight. Accepting `grant-succeeded` from
 *    `awaiting-admin-consent` would record evidence for work nobody did.
 */
/**
 * Which states an attempt never leaves is the CONTRACT's answer, not a second one kept here.
 *
 * I added a local copy of this list while wiring token custody, and a local copy is precisely the defect this
 * codebase keeps finding: two hand-written lists of the same rule drift, and the one that destroys credentials is
 * the worse of the two to have wrong. `EXPRESS_TERMINAL_STATES` already existed in the contracts package and is
 * re-exported here so callers in this folder have one obvious place to reach for.
 */
export { EXPRESS_TERMINAL_STATES };

/** Is this a state an attempt never leaves? Reads the contract's list, never a copy of it. */
export function isTerminalExpressState(s: ExpressConnectState): boolean {
  return (EXPRESS_TERMINAL_STATES as readonly string[]).includes(s);
}

/** Every state, in one list, so "the machine covers every state" is a checkable claim (audit P1, 2026-10-04). */
export const EXPRESS_STATES: readonly ExpressConnectState[] = [
  'not-started', 'awaiting-admin-consent', 'awaiting-subscription-admin', 'granting', 'partial',
  'cancellation-requested', 'recovery-required', 'granted', 'failed', 'abandoned',
] as const;

/** States no ordinary write may move: the terminal ones, plus a cancellation whose outcome is not yet known. */
export const EXPRESS_FROZEN_STATES: readonly ExpressConnectState[] = [...EXPRESS_TERMINAL_STATES, 'cancellation-requested'];

const LIVE: readonly ExpressConnectState[] = EXPRESS_STATES.filter(s => !isTerminalExpressState(s));
const OPEN: readonly ExpressConnectState[] = LIVE.filter(s => s !== 'cancellation-requested');

/** The grant operation's own status, kept beside the attempt state it mirrors so neither drifts. */
export const GRANT_OPERATION_STATUS = {
  running: 'running', partial: 'partial', recoveryRequired: 'recovery-required', complete: 'complete',
} as const;

/**
 * EVERY WRITE OF AN ATTEMPT'S STATE, NAMED — the table the audit found missing (P1, 2026-10-04).
 *
 * `applyExpressEvent` above decides the transitions that depend only on (state, event). Most writes are not like
 * that: they are fenced database updates whose outcome depends on stored facts (a journal's length, a cancellation
 * flag, a lease), so they run as one atomic Mongo update and could not call a pure function mid-write. Before this
 * table those writes simply wrote whatever string they chose, and three of the ten states (`partial`,
 * `recovery-required`, `cancellation-requested`) existed nowhere but in those writes. Now each write names its
 * transition here; `patchLive` refuses a write its transition does not allow, and the repositories take their source
 * and target states from these lists instead of from literals.
 *
 * `keepsState` marks progress writes (discovery, scope, a stored token) that must not change the state at all.
 * `needs` records what the transition requires that may lapse: `window` (the setup's working window is still open)
 * and `token` (the setup still holds delegated Azure access). A state whose every exit needs either is a dead end
 * once they lapse — the property the no-dead-end test checks.
 */
export interface ExpressTransitionRule {
  from: readonly ExpressConnectState[];
  to: readonly ExpressConnectState[];
  keepsState?: true;
  needs?: ReadonlyArray<'window' | 'token'>;
  /** Who performs it: the signed-in owner, a second administrator, Microsoft's callback, or a background job. */
  by: 'owner' | 'administrator' | 'callback' | 'job';
}

export const EXPRESS_TRANSITIONS = {
  created: { from: [], to: ['not-started'], by: 'owner' },
  'authorization-issued': { from: ['not-started', 'awaiting-admin-consent'], to: ['awaiting-admin-consent'], by: 'owner' },
  'guest-authorization-issued': { from: ['awaiting-subscription-admin'], to: ['awaiting-subscription-admin'], by: 'administrator' },
  /** W5 TOKEN=REUSE: a fresh setup adopts its Microsoft connection's Azure access instead of a second sign-in. */
  'access-handed-over': { from: ['not-started'], to: ['awaiting-admin-consent'], by: 'owner' },
  'setup-annotated': { from: OPEN, to: OPEN, keepsState: true, by: 'owner' },
  'personal-directory': { from: ['awaiting-admin-consent'], to: ['failed'], by: 'callback' },
  'arm-authorized': { from: ['awaiting-admin-consent'], to: ['awaiting-admin-consent'], keepsState: true, needs: ['window'], by: 'callback' },
  'guest-authorized': { from: ['awaiting-subscription-admin'], to: ['granting'], needs: ['window'], by: 'callback' },
  'consent-verified': { from: ['awaiting-admin-consent'], to: ['granting'], needs: ['window'], by: 'callback' },
  'consent-declined': { from: ['awaiting-admin-consent'], to: ['failed'], by: 'callback' },
  /** Demo-only simulator path (`EXPRESS_CONSENT_SIMULATOR`), routed through `applyExpressEvent`. */
  'consent-simulated': { from: ['awaiting-admin-consent'], to: ['granting', 'awaiting-subscription-admin'], by: 'owner' },
  /** Legacy v1 handoff resume, routed through `applyExpressEvent`. */
  'admin-resumed': { from: ['awaiting-subscription-admin'], to: ['granting'], by: 'administrator' },
  'handoff-issued': { from: ['granting', 'awaiting-subscription-admin'], to: ['awaiting-subscription-admin'], by: 'owner' },
  'grant-claimed': { from: ['granting', 'partial', 'recovery-required'], to: ['granting'], needs: ['window', 'token'], by: 'owner' },
  'grant-released-unstarted': { from: ['granting'], to: ['granting'], keepsState: true, by: 'owner' },
  /** From `cancellation-requested` too: a cancel can land while the write is in flight, and its outcome is unknown. */
  'grant-failed': { from: ['granting', 'cancellation-requested'], to: ['partial', 'recovery-required'], by: 'owner' },
  'grant-succeeded': { from: ['granting'], to: ['granted'], by: 'owner' },
  'cancel-requested': { from: LIVE, to: ['cancellation-requested', 'recovery-required', 'abandoned'], by: 'owner' },
  /**
   * W4: "Finish setup". A partial or unreconciled setup hands its directory, subscription and scope to ONE new
   * linked setup and closes. Needs no open window and no token — which is the point: before this, every exit from
   * these two states needed both, so once the 60-minute window lapsed the only way forward was starting over.
   */
  'resumed-elsewhere': { from: ['partial', 'recovery-required'], to: ['abandoned'], by: 'owner' },
  /**
   * GRANT-1 (build review round 5): "Finish setup" on a NEW connection whose target already has a saved connection.
   * Nothing is left to finish, so the stopped setup is marked `superseded` in place instead of opening a linked setup
   * whose grant could only be refused. Keeps the state; changes the failure reason.
   */
  'superseded-on-resume': { from: ['partial', 'recovery-required'], to: ['partial', 'recovery-required'], keepsState: true, by: 'owner' },
  'lease-lost': { from: LIVE, to: ['recovery-required'], by: 'job' },
  'window-closed': { from: LIVE, to: ['recovery-required', 'abandoned'], by: 'job' },
} as const satisfies Record<string, ExpressTransitionRule>;

export type ExpressTransitionName = keyof typeof EXPRESS_TRANSITIONS;

/** Why a write is not allowed by its named transition, or null when it is. */
export function checkExpressTransition(name: ExpressTransitionName, from: ExpressConnectState, to: ExpressConnectState): string | null {
  const rule: ExpressTransitionRule = EXPRESS_TRANSITIONS[name];
  if (!rule.from.includes(from)) return `${name} cannot start from ${from}`;
  if (rule.keepsState ? to !== from : !rule.to.includes(to)) return `${name} cannot move ${from} to ${to}`;
  return null;
}

/** The states a named transition may start from — for the filter of an atomic database write. */
export function transitionSources(name: ExpressTransitionName): ExpressConnectState[] {
  return [...EXPRESS_TRANSITIONS[name].from];
}

/**
 * A target state for an atomic database write, checked against the table. Called at module load by the
 * repositories, so a target the table does not allow fails the import (and every test that loads it).
 */
export function transitionTarget(name: ExpressTransitionName, state: ExpressConnectState): ExpressConnectState {
  const rule: ExpressTransitionRule = EXPRESS_TRANSITIONS[name];
  if (!rule.to.includes(state)) throw new Error(`express transition ${name} has no target ${state}`);
  return state;
}

export function applyExpressEvent(current: ExpressConnectState, event: ExpressEvent): ExpressTransition {
  if (isTerminalExpressState(current)) {
    return stay(current, `attempt is terminal (${current}) — start a new attempt instead of reviving this one`);
  }

  switch (event.kind) {
    case 'start':
      return current === 'not-started'
        ? move('awaiting-admin-consent')
        : stay(current, 'already started');

    case 'consent-granted':
      if (current !== 'awaiting-admin-consent') return stay(current, 'consent is only expected while awaiting it');
      // The two-administrator fork. A wait is NOT a failure — the customer has done everything asked of them.
      return event.signerCanAssignRoles
        ? move('granting')
        : move('awaiting-subscription-admin', { needsHandoff: true });

    case 'consent-declined':
      return current === 'awaiting-admin-consent'
        ? move('failed', { failureReason: 'consent-declined' })
        : stay(current, 'no consent was outstanding');

    case 'admin-resumed':
      return current === 'awaiting-subscription-admin'
        ? move('granting')
        : stay(current, 'nothing is waiting for a subscription admin');

    case 'grant-succeeded':
      // Only from `granting`: evidence must describe work that was actually in flight.
      return current === 'granting'
        ? move('granted', { evidence: event.evidence })
        : stay(current, 'no grant was in flight');

    case 'grant-failed':
      return current === 'granting'
        ? move('failed', { failureReason: event.reason })
        : stay(current, 'no grant was in flight');

    case 'abandoned':
      return move('abandoned', { failureReason: event.reason === 'expired' ? 'expired' : null });

    default: {
      // Exhaustiveness: a new event must be handled explicitly. It still refuses at runtime rather than throwing —
      // an unmodelled event is a reason to do nothing, not to crash a customer's onboarding.
      const _exhaustive: never = event;
      void _exhaustive;
      return stay(current, 'unrecognised event');
    }
  }
}
