// ONE rule for "a start Azure accepted that has not yet been observed running" — shared by every surface that reads a
// box's recorded start-failure class (`lastStartError`), so they cannot disagree about whether that class is still a
// LIVE block (§3.6 one source of truth). Pure: no I/O, no clock.

/** The row fields the rule reads. `startAcceptedAt` is `unknown` on purpose: a damaged row may carry a string or junk. */
export interface StartPendingFields {
  startAcceptedAt?: unknown;
  powerState?: string | null;
  desiredState?: string | null;
}

/**
 * True ⇒ Azure accepted the last start, the box is not observed running, and a start is still wanted. The failure class
 * still on the row is then a PRIOR failure ("previous failure"), not a current block: no block reason, no capacity/quota
 * flag, no alert, no backoff countdown (the worker treats the state the same way — its next converge records the
 * accepted-but-not-running start as a failure and only then backs off).
 * Only a real instant counts (a string or an invalid Date from a damaged row is not pending), and only while a start is
 * still wanted: a box that wants to be stopped is not 'waiting' for anything. `powerState` is compared case-insensitively,
 * exactly as the idle service reads it (`spotStateOf`), so 'Running' is observed-running too.
 */
export function isStartPending(doc: StartPendingFields): boolean {
  const at = doc.startAcceptedAt;
  return at instanceof Date && !isNaN(at.getTime()) && String(doc.powerState).toLowerCase() !== 'running' && doc.desiredState !== 'stopped';
}
