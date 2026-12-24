/**
 * The drain-claim rule — held to the parking defect that produced F03 and to the concurrency argument that makes
 * a second drainer safe.
 *
 * The reproduced defect (measured 2026-09-08, five deliveries of one genuine eviction): answers 1 accepted +
 * 4 deduped, ARM reads 1, applied 0, record `{state: pending, attempts: 1}`, backlog 1 — forever. `listPending`
 * existed for the backstop and had no caller.
 *
 * These are durable-data invariants (§2 core 3): the record IS the customer's eviction fact, and the delivery
 * that carried it is gone. Losing it loses the fact, and the redelivery already answered "fine".
 */
import { decideDrainClaim, MAX_DRAIN_ATTEMPTS } from './event-drain-claim';

const IDLE = 120_000;
const NOW = Date.parse('2026-09-08T12:00:00.000Z');
const agoMs = (ms: number) => new Date(NOW - ms);
const inMs = (ms: number) => new Date(NOW + ms);

describe('decideDrainClaim', () => {
  it('durable evidence capture survives the attempt cap while respecting live ownership and idle backoff', () => {
    const pending = { attempts: 99, stopCapturePending: true, receivedAt: agoMs(600_000) };
    expect(decideDrainClaim(pending, NOW, IDLE)).toEqual({ action: 'claim', countsAsAttempt: false, reason: 'unheld' });
    expect(decideDrainClaim({ ...pending, leaseOwner: 'old', leaseExpiresAt: agoMs(IDLE + 1) }, NOW, IDLE))
      .toEqual({ action: 'claim', countsAsAttempt: true, reason: 'reclaimed-after-a-dead-drain' });
    expect(decideDrainClaim({ ...pending, leaseOwner: 'live', leaseExpiresAt: inMs(1_000) }, NOW, IDLE))
      .toEqual({ action: 'skip', reason: 'held-by-a-live-lease' });
    expect(decideDrainClaim({ ...pending, leaseExpiresAt: agoMs(1_000) }, NOW, IDLE))
      .toEqual({ action: 'skip', reason: 'too-recent-to-be-abandoned' });
  });
  it('THE BACKSTOP: an untouched record older than the idle window is claimed, and costs no attempt', () => {
    // This is the F03 record: held once inline, left pending, never looked at again.
    const v = decideDrainClaim({ attempts: 1, receivedAt: agoMs(IDLE + 1) }, NOW, IDLE);
    expect(v).toEqual({ action: 'claim', countsAsAttempt: false, reason: 'unheld' });
  });

  it('THE INLINE OWNER: a freshly-arrived record is left alone — its inline drain may still be running', () => {
    // The same shape as the F04 fix: a live owner owns its row, and the worker waits rather than racing it.
    const v = decideDrainClaim({ attempts: 0, receivedAt: agoMs(1_000) }, NOW, IDLE);
    expect(v).toEqual({ action: 'skip', reason: 'too-recent-to-be-abandoned' });
  });

  it('THE LIVE LEASE: another worker holding an unexpired lease is never disturbed', () => {
    const v = decideDrainClaim(
      { attempts: 2, receivedAt: agoMs(600_000), leaseOwner: 'w-other', leaseExpiresAt: inMs(30_000) },
      NOW, IDLE,
    );
    expect(v).toEqual({ action: 'skip', reason: 'held-by-a-live-lease' });
  });

  it('A DEAD DRAIN: an expired lease is reclaimed AND charged an attempt', () => {
    // The drainer took the record and never gave it back. Charging the attempt is what bounds a record that
    // kills whatever picks it up — an ordinary hold is charged by drainRecord, this branch charges the crash.
    const v = decideDrainClaim(
      { attempts: 2, receivedAt: agoMs(600_000), leaseOwner: 'w-dead', leaseExpiresAt: agoMs(IDLE + 1) },
      NOW, IDLE,
    );
    expect(v).toEqual({ action: 'claim', countsAsAttempt: true, reason: 'reclaimed-after-a-dead-drain' });
  });

  it('an expired lease still respects the idle window — the back-off applies to a reclaim too', () => {
    const v = decideDrainClaim(
      { attempts: 2, receivedAt: agoMs(600_000), leaseOwner: 'w-dead', leaseExpiresAt: agoMs(1_000) },
      NOW, IDLE,
    );
    expect(v).toEqual({ action: 'skip', reason: 'too-recent-to-be-abandoned' });
  });

  it('THE BACK-OFF: after a release, the window is measured from the RELEASE, not from arrival', () => {
    // An old record just attempted is NOT re-attempted on the next tick; otherwise a persistent ARM outage burns
    // all 8 attempts in 8 ticks and parks a record that would have succeeded minutes later.
    const justReleased = { attempts: 3, receivedAt: agoMs(3_600_000), leaseOwner: null, leaseExpiresAt: agoMs(1_000) };
    expect(decideDrainClaim(justReleased, NOW, IDLE)).toEqual({ action: 'skip', reason: 'too-recent-to-be-abandoned' });
    const releasedLongAgo = { ...justReleased, leaseExpiresAt: agoMs(IDLE + 1) };
    expect(decideDrainClaim(releasedLongAgo, NOW, IDLE)).toEqual({ action: 'claim', countsAsAttempt: false, reason: 'unheld' });
  });

  it('POISON: a record at the attempts cap is parked terminal, never claimed again', () => {
    const v = decideDrainClaim({ attempts: MAX_DRAIN_ATTEMPTS, receivedAt: agoMs(600_000) }, NOW, IDLE);
    expect(v).toEqual({ action: 'park', reason: 'retry-exhausted' });
  });

  it('the cap is a floor, not an equality — an over-counted record is parked, not resurrected', () => {
    const v = decideDrainClaim({ attempts: MAX_DRAIN_ATTEMPTS + 5, receivedAt: agoMs(600_000) }, NOW, IDLE);
    expect(v).toEqual({ action: 'park', reason: 'retry-exhausted' });
  });

  it('THE THIRD INSTANCE: a capped record whose INLINE owner may still be live is not parked yet', () => {
    // Parking is a terminal write. The inline drain holds no lease at all, so the idle window is the ONLY thing
    // protecting it — which is why the window is checked before the cap. One extra tick, and no terminal answer
    // written over a party that is still working. (F04 and the park-under-a-lease case are the other two.)
    expect(decideDrainClaim({ attempts: MAX_DRAIN_ATTEMPTS, receivedAt: agoMs(1_000) }, NOW, IDLE))
      .toEqual({ action: 'skip', reason: 'too-recent-to-be-abandoned' });
    // …and one window later it IS parked: the bound still holds, it is merely not raced.
    expect(decideDrainClaim({ attempts: MAX_DRAIN_ATTEMPTS, receivedAt: agoMs(IDLE) }, NOW, IDLE))
      .toEqual({ action: 'park', reason: 'retry-exhausted' });
  });

  it('a LIVE lease outranks the attempts cap — parking under a live owner is exactly the F04 mistake', () => {
    // Writing a terminal state underneath a worker that is mid-drain destroys the record its owner is about to
    // confirm. The lease check therefore comes FIRST, and this pins that order.
    const v = decideDrainClaim(
      { attempts: MAX_DRAIN_ATTEMPTS + 2, receivedAt: agoMs(600_000), leaseOwner: 'w-live', leaseExpiresAt: inMs(10_000) },
      NOW, IDLE,
    );
    expect(v).toEqual({ action: 'skip', reason: 'held-by-a-live-lease' });
  });

  it('a lease with an UNREADABLE expiry is treated as live, not as free (fail closed)', () => {
    for (const bad of [null, undefined, 'not-a-date']) {
      expect(decideDrainClaim({ attempts: 0, receivedAt: agoMs(600_000), leaseOwner: 'w', leaseExpiresAt: bad as never }, NOW, IDLE))
        .toEqual({ action: 'skip', reason: 'held-by-a-live-lease' });
    }
  });

  it('the boundary is stated, not left to chance: the window is "idle for AT LEAST idleMs"', () => {
    // One millisecond short is too recent; exactly the window has been idle for the whole window and is claimable.
    // Pinned because a boundary nobody decided is a boundary the next edit moves silently.
    expect(decideDrainClaim({ attempts: 0, receivedAt: agoMs(IDLE - 1) }, NOW, IDLE))
      .toEqual({ action: 'skip', reason: 'too-recent-to-be-abandoned' });
    expect(decideDrainClaim({ attempts: 0, receivedAt: agoMs(IDLE) }, NOW, IDLE))
      .toEqual({ action: 'claim', countsAsAttempt: false, reason: 'unheld' });
  });

  it('a row with NO timestamp at all is claimable, not stranded', () => {
    // Fail-closed on the QUEUE, not on the record: an unstamped row is a bookkeeping fault, and never draining it
    // is the leak this whole module exists to close.
    expect(decideDrainClaim({ attempts: 0 }, NOW, IDLE)).toEqual({ action: 'claim', countsAsAttempt: false, reason: 'unheld' });
  });

  it('an unparseable receivedAt does not strand the record either', () => {
    expect(decideDrainClaim({ attempts: 0, receivedAt: 'garbage' as never }, NOW, IDLE))
      .toEqual({ action: 'claim', countsAsAttempt: false, reason: 'unheld' });
  });

  /**
   * L01 — "this failed and we retried" and "this cannot be processed yet" were sharing one retry budget.
   *
   * An AWS record HOLDS on every pass by design: its reconcile-against-API confirmer is GATE-D and unwired, so
   * nothing about the hold is a failure. `mt-events.service` documented the right rule — such a record is not
   * parked at a cap, because there is no AWS backstop and a terminal park sets the GLOBAL dedupe row, turning the
   * provider's next redelivery into a dropped duplicate. The drain worker's generic cap then overrode it on the
   * ninth pass: a new consumer breaking a rule the service already had.
   */
  it('a record waiting on an unbuilt capability is SKIPPED at the cap, never parked as retry-exhausted', () => {
    const waiting = {
      attempts: MAX_DRAIN_ATTEMPTS + 3, receivedAt: agoMs(600_000), awaitingCapability: 'aws-confirmer-gate-d',
    };
    expect(decideDrainClaim(waiting, NOW, IDLE))
      .toEqual({ action: 'skip', reason: 'awaiting-an-unbuilt-capability' });
  });

  it('the SAME record without that mark is still parked — the exemption is the mark, not the provider', () => {
    // Pins that the rule reads the record rather than guessing from context, and that the ordinary poison bound
    // is untouched.
    expect(decideDrainClaim({ attempts: MAX_DRAIN_ATTEMPTS + 3, receivedAt: agoMs(600_000) }, NOW, IDLE))
      .toEqual({ action: 'park', reason: 'retry-exhausted' });
  });

  it('waiting on a capability does not override a LIVE lease — the ordering that F04 is about is unchanged', () => {
    const held = {
      attempts: 0, receivedAt: agoMs(600_000), awaitingCapability: 'aws-confirmer-gate-d',
      leaseOwner: 'w-1', leaseExpiresAt: new Date(NOW + 60_000),
    };
    expect(decideDrainClaim(held, NOW, IDLE)).toEqual({ action: 'skip', reason: 'held-by-a-live-lease' });
  });

  it('an EMPTY mark is not a mark — only a real reason exempts a record', () => {
    // Guards the obvious way this becomes a blanket exemption: a field defaulted to '' would exempt everything.
    for (const mark of [undefined, null, '']) {
      expect(decideDrainClaim(
        { attempts: MAX_DRAIN_ATTEMPTS, receivedAt: agoMs(600_000), awaitingCapability: mark }, NOW, IDLE,
      )).toEqual({ action: 'park', reason: 'retry-exhausted' });
    }
  });
});

describe('a record whose DECISION is already taken (L04)', () => {
  /**
   * The attempt cap exists for a record that keeps failing to REACH a decision. A record that reached one owes
   * only its consequences, and parking it would write `rejected: retry-exhausted` over a settled, fenced outcome
   * while abandoning the audit row or mirror update that decision still owes — discarding work and misstating
   * what happened, in one write.
   */
  it('is CLAIMED to be finished, never parked, even past the attempt cap', () => {
    const v = decideDrainClaim(
      { attempts: 99, decidedState: 'applied', receivedAt: new Date(0), leaseOwner: null, leaseExpiresAt: null },
      Date.now(), 1_000,
    );
    expect(v).toEqual({ action: 'claim', countsAsAttempt: true, reason: 'finishing-a-decision-already-taken' });
  });

  it('does not disturb the cap for a record that never reached a decision', () => {
    const v = decideDrainClaim(
      { attempts: 99, receivedAt: new Date(0), leaseOwner: null, leaseExpiresAt: null },
      Date.now(), 1_000,
    );
    expect(v).toEqual({ action: 'park', reason: 'retry-exhausted' });
  });

  it('still yields to a LIVE lease — being decided does not mean being unowned', () => {
    const v = decideDrainClaim(
      { attempts: 99, decidedState: 'applied', receivedAt: new Date(0), leaseOwner: 'w-live', leaseExpiresAt: new Date(Date.now() + 60_000) },
      Date.now(), 1_000,
    );
    expect(v).toEqual({ action: 'skip', reason: 'held-by-a-live-lease' });
  });
});
