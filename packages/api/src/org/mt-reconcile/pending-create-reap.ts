/**
 * When may the worker delete a PENDING create reservation?
 *
 * WHY THIS IS A FILE AND NOT AN `if` (F04, plan/code review 2026-09-08). The reaper deleted a reservation the
 * moment it found a mirrored VM carrying that reservation's `spotCreateId` tag — with no check on the row's age
 * and no check on whether anything still owned it. So: the create saga creates the Azure VM (tagged), carries on
 * attaching data disks, the worker's next sync discovers the VM, the reaper sees `landed` and removes the
 * reservation, and the saga then calls `markProvisioned`, matches nothing, and throws
 * `server reservation … vanished before confirm`. The API answers with an error while the VM exists in Azure and
 * **bills**, and the record identity the caller was given is gone.
 *
 * THE ROOT CAUSE, stated precisely, because it decides the fix: the reaper treated "the VM has landed in Azure"
 * as "the create saga has finished". They are different events. The saga owns the reservation until it either
 * confirms it or gives up on it — and nothing in the row said so, which is why the reaper could not tell.
 *
 * THE TELL: this path wrote its audit row as `create-resolved`, with the text "pending reservation resolved — the
 * created VM landed … cap no longer double-counted". The code believed it was the happy path. A race that files
 * itself as a success is worse than one that throws, because nothing in the log says a customer lost a record.
 *
 * WHAT DOES NOT CHANGE: the `landed` branch still exists and still resolves the duplicate row it was written for.
 * It just waits for the owner to let go first. And the 30-minute window is unchanged — it is deliberately longer
 * than the provisioner's 10-minute budget, so a slow-but-alive create is never reaped.
 *
 * PURE (§3.6): a function of (row state, landed?, now). No I/O, so every interleaving is a test rather than a
 * timing experiment.
 */

/** What the worker should do with one pending reservation. */
export type ReapVerdict =
  /** Leave it alone — something still owns it, or it is not yet old enough to be presumed abandoned. */
  | { action: 'keep'; reason: 'owned-by-a-live-create' | 'unresolved-and-young' }
  /** Its owner released it AND the VM landed: remove the duplicate reservation. */
  | { action: 'reap'; reason: 'resolved-after-owner-released' }
  /** Nothing resolved it and it has outlived the window: presume abandoned and free the cap slot. */
  | { action: 'reap'; reason: 'stale' };

export interface PendingCreateRow {
  /** `creating` = a saga is running. `create-timeout` = the saga gave up and stamped the row (it released it). */
  powerState: string;
  /** Age is measured from whichever of these the writers last stamped. */
  lastSeenAt?: Date | string | null;
  lastActionAt?: Date | string | null;
}

/**
 * `create-timeout` is the ONLY state in which the create saga has let go.
 *
 * `markCreateTimedOut` stamps it precisely because the Azure LRO may still land — the row is marked rather than
 * deleted, and the worker resolves it later. A `creating` row, by contrast, has a live owner that is going to call
 * `markProvisioned` on it.
 */
const RELEASED_BY_ITS_OWNER = 'create-timeout';

/**
 * The states in which a row IS a pending create reservation, and therefore the only ones the reaper may delete.
 *
 * ONE definition, used by the reaper's own filter AND by the conditional delete, because those two must agree: a
 * filter that says "this is a reservation" and a delete that says "remove this id whatever it has become" is the
 * gap F04-B was (below).
 */
export const PENDING_CREATE_STATES: readonly string[] = ['creating', RELEASED_BY_ITS_OWNER];

export function decidePendingCreateReap(
  row: PendingCreateRow,
  landed: boolean,
  nowMs: number,
  staleMs: number,
): ReapVerdict {
  const stamp = row.lastSeenAt ?? row.lastActionAt;
  const ageMs = stamp ? nowMs - new Date(stamp).getTime() : Number.POSITIVE_INFINITY;
  const released = row.powerState === RELEASED_BY_ITS_OWNER;

  /**
   * THE FIX, and it is one clause. `landed` used to bypass the age check on its own, so a reservation whose saga
   * was still attaching disks was deleted underneath it. A landed VM only RESOLVES a reservation whose owner has
   * already released it; while a create is live, the reservation belongs to that create and waits out the window
   * like anything else.
   */
  if (landed && released) return { action: 'reap', reason: 'resolved-after-owner-released' };
  if (ageMs > staleMs) return { action: 'reap', reason: 'stale' };
  return { action: 'keep', reason: landed ? 'owned-by-a-live-create' : 'unresolved-and-young' };
}
