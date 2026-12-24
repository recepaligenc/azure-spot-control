/**
 * May this worker take one pending event record, and does taking it cost the record an attempt?
 *
 * WHY THIS IS A FILE AND NOT AN `if` (F03, plan/code review 2026-09-08). `MtEventsService.drainRecord` ran on the
 * FIRST inline handling only. When that handling HELD — an ARM read the account's credential could not complete —
 * the record stayed `pending` and the global dedupe row stayed `pending` too. Every redelivery of the same event
 * then hit `claim() === 'duplicate-pending'` and answered `deduped`, which is a SUCCESS answer, without
 * re-processing anything. `event-store.ts` declared `listPending` for exactly this backstop and NOTHING called it.
 *
 * MEASURED before the fix, five deliveries of one genuine eviction event:
 *   answers 1 accepted + 4 deduped · ARM reads 1 · applied 0 · record {state: pending, attempts: 1} · backlog 1.
 * The eviction is never recorded, the customer's box is never marked evicted, and every delivery said "fine".
 *
 * THE ROOT CAUSE: the dedupe barrier decides WHO drains, and it hands that right to exactly one caller — the one
 * that won the insert. When that caller fails to reach a terminal state, the right to drain is not handed on to
 * anybody. There was no second owner. This module is the rule the second owner uses to take it.
 *
 * THE THREE FACTS IT SEPARATES, because collapsing any two of them is how the naive version goes wrong:
 *  - a LIVE lease means another worker is on it right now → leave it;
 *  - a record nobody has touched RECENTLY may still have its inline owner mid-drain → leave it (this is the same
 *    shape as the F04 fix: a live owner owns its row, and the worker waits it out rather than racing it);
 *  - an EXPIRED lease means a prior drain took the record and never gave it back — it died holding it. Reclaiming
 *    that one COSTS AN ATTEMPT, because a record that kills its drainer must not be retried forever. That is the
 *    only branch that charges an attempt here; every ordinary hold is charged by `drainRecord` itself.
 *
 * PURE (§3.6): a function of (row state, now). No I/O, so every interleaving is a test rather than a timing
 * experiment. The CAS in the repository is what makes the verdict safe under concurrency; this decides what to ask
 * for, the CAS decides who gets it.
 */

/**
 * The bounded-retry cap (§6.1 "attempts-bounded"). A record held this many times is parked terminal
 * (`rejected:retry-exhausted`) rather than retried forever — an unbounded hold is a silent work-queue leak.
 *
 * THIS IS THE ONE DEFINITION. It used to live as a private `MAX_ATTEMPTS` inside `mt-events.service.ts`; the drain
 * worker needs the same number to park a record whose drainer keeps dying, and a second copy beside the first is
 * how the next correction reaches one and not the other (author's-half rule 2 — one canonical rule per contract).
 */
export const MAX_DRAIN_ATTEMPTS = 8;

/** What the worker should do with one candidate record. */
export type DrainClaimVerdict =
  /** Another worker holds a live lease on it — leave it entirely. */
  | { action: 'skip'; reason: 'held-by-a-live-lease' }
  /** Nothing holds it, but it was touched too recently to presume its owner is gone. */
  | { action: 'skip'; reason: 'too-recent-to-be-abandoned' }
  /** Waiting on a capability that is not built. Nothing failed, so nothing is exhausted (L01). */
  | { action: 'skip'; reason: 'awaiting-an-unbuilt-capability' }
  /** It has exhausted its attempts — park it terminal so the queue does not leak a forever-pending row. */
  | { action: 'park'; reason: 'retry-exhausted' }
  /** Take it. `countsAsAttempt` is true only when a prior drain died holding it. */
  | { action: 'claim'; countsAsAttempt: boolean; reason: 'unheld' | 'reclaimed-after-a-dead-drain' | 'finishing-a-decision-already-taken' };

export interface DrainCandidate {
  attempts: number;
  /** An authenticated normalized work item still owes durable evidence capture, not a terminal verdict. */
  stopCapturePending?: boolean;
  /**
   * Set while the record is waiting on a capability that is not built (see `EventRecordDoc.awaitingCapability`).
   * Such a record is NOT retry-exhausted — nothing has failed — so the attempt cap does not park it.
   */
  awaitingCapability?: string | null;
  /**
   * Set once this record's owner COMMITTED an outcome (see `EventRecordDoc.decidedState`). Such a record owes
   * only the consequences of a settled decision, so the attempt cap must not park it — parking would overwrite
   * that decision with `rejected: retry-exhausted` and abandon the work it still owes.
   */
  decidedState?: string | null;
  /** When the record arrived. The idle window is measured from here until a lease has ever been taken. */
  receivedAt?: Date | string | null;
  /** Set while a worker holds it; cleared on release. A set owner with a past expiry means that drain DIED. */
  leaseOwner?: string | null;
  /**
   * While `leaseOwner` is set: when the claim stops being valid. After a release: WHEN it was released — so the
   * idle window below doubles as the retry back-off, and a held record is not re-attempted on the very next tick.
   */
  leaseExpiresAt?: Date | string | null;
}

const msOf = (v: Date | string | null | undefined): number | null => {
  if (v === null || v === undefined) return null;
  const t = new Date(v).getTime();
  return Number.isFinite(t) ? t : null;
};

/**
 * @param row     the candidate as stored
 * @param nowMs   the worker's clock
 * @param idleMs  how long a record must be untouched before a second owner may take it. Serves two purposes at
 *                once, deliberately: it is the inline owner's grace period on the first pass, and the back-off
 *                between two worker attempts afterwards.
 */
export function decideDrainClaim(row: DrainCandidate, nowMs: number, idleMs: number): DrainClaimVerdict {
  const expiresMs = msOf(row.leaseExpiresAt);
  const held = !!row.leaseOwner;

  // A live lease outranks everything, INCLUDING the attempts cap: parking a record another worker is mid-drain on
  // would write a terminal state underneath a live owner — the precise mistake F04 was.
  if (held && expiresMs !== null && expiresMs > nowMs) return { action: 'skip', reason: 'held-by-a-live-lease' };

  // A lease with no readable expiry is treated as LIVE, not as free. Fail closed: the cost of waiting one window
  // is a delayed retry; the cost of guessing wrong is two concurrent drains of the same record.
  if (held && expiresMs === null) return { action: 'skip', reason: 'held-by-a-live-lease' };

  /**
   * THE IDLE WINDOW IS CHECKED BEFORE THE CAP, and the order is the point.
   *
   * Parking is a TERMINAL write, and this is the third instance of one defect shape found in this area: F04
   * deleted a reservation under a live create saga; the worker's first draft parked a record under a live LEASE;
   * and parking before this check would write terminal under a live INLINE owner — the ingest call that holds no
   * lease at all and is protected only by this window. All three are "a second party wrote a final answer while
   * the first party was still working". Costing a capped record one extra tick is the whole price of closing it.
   *
   * `leaseExpiresAt` when unheld is the RELEASE time; before any lease has been taken there is none, and the
   * record's arrival is what the window measures from. A row with neither stamp is treated as infinitely idle:
   * it is a bookkeeping fault, and refusing to ever drain it is the worse of the two failures.
   */
  const lastTouchedMs = expiresMs ?? msOf(row.receivedAt);
  if (lastTouchedMs !== null && nowMs - lastTouchedMs < idleMs) {
    return { action: 'skip', reason: 'too-recent-to-be-abandoned' };
  }

  /**
   * The cap parks a record whose RETRIES are spent. A record waiting on an unbuilt capability has spent none —
   * nothing failed, and there is nothing to have exhausted. Parking it would write `rejected: retry-exhausted`,
   * which is both a false statement about what happened and, for AWS, a silent loss: the global dedupe row goes
   * terminal, so the provider's next redelivery is dropped as a duplicate, and no backstop catches the fact.
   */
  if (row.awaitingCapability) return { action: 'skip', reason: 'awaiting-an-unbuilt-capability' };

  /**
   * A record whose DECISION is already settled is not waiting on a retry of its question — its consequences are
   * outstanding, and parking it would write `rejected: retry-exhausted` OVER a decision that was taken, fenced,
   * and partly acted upon (L04, r2). That is worse than the failure the cap exists to stop: it discards a
   * settled outcome and abandons the audit row or mirror update that decision still owes, while stating that the
   * event was rejected for running out of retries — which is not what happened.
   *
   * The cap still governs everything it was written for: a record that keeps failing to REACH a decision.
   */
  if (row.decidedState) return { action: 'claim', countsAsAttempt: true, reason: 'finishing-a-decision-already-taken' };

  // Capture failures/outages cannot consume the evidence obligation. Ordinary lease and idle fences above
  // still apply; batches/backoff remain bounded. Invalid/unsupported facts receive an explicit receipt instead.
  if (row.stopCapturePending) return held
    ? { action: 'claim', countsAsAttempt: true, reason: 'reclaimed-after-a-dead-drain' }
    : { action: 'claim', countsAsAttempt: false, reason: 'unheld' };

  if (row.attempts >= MAX_DRAIN_ATTEMPTS) return { action: 'park', reason: 'retry-exhausted' };

  return held
    ? { action: 'claim', countsAsAttempt: true, reason: 'reclaimed-after-a-dead-drain' }
    : { action: 'claim', countsAsAttempt: false, reason: 'unheld' };
}
