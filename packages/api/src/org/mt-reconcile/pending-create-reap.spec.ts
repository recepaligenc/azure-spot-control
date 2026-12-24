/**
 * The pending-create reaper — held to the race that produced F04.
 *
 * The reproduced defect: the create saga creates the Azure VM (tagged with the reservation's `spotCreateId`),
 * carries on attaching disks, the worker's sync discovers the VM, and the reaper — seeing `landed` — deletes the
 * reservation with no age check and no owner check. `markProvisioned` then matches nothing and throws
 * `server reservation … vanished before confirm`, while the VM exists in Azure and **bills**.
 *
 * These are durable-data invariants (§2 core 3): losing the reservation loses the identity the API handed the
 * caller for a resource that is now costing money.
 */
import { decidePendingCreateReap } from './pending-create-reap';

const STALE = 30 * 60_000;
const NOW = Date.parse('2026-09-08T12:00:00.000Z');
const agoMin = (m: number) => new Date(NOW - m * 60_000);

describe('decidePendingCreateReap', () => {
  it('THE RACE: a LIVE create keeps its reservation even though the VM has landed', () => {
    // This is the exact interleaving. Before the fix, `landed` bypassed the age check and the row was deleted
    // while the saga was still running — so the saga's confirm found nothing.
    const v = decidePendingCreateReap({ powerState: 'creating', lastActionAt: agoMin(2) }, true, NOW, STALE);
    expect(v).toEqual({ action: 'keep', reason: 'owned-by-a-live-create' });
  });

  it('a landed VM DOES resolve the reservation once its owner has released it', () => {
    // `create-timeout` is stamped by markCreateTimedOut — the saga gave up, so nothing is going to confirm.
    const v = decidePendingCreateReap({ powerState: 'create-timeout', lastSeenAt: agoMin(1) }, true, NOW, STALE);
    expect(v).toEqual({ action: 'reap', reason: 'resolved-after-owner-released' });
  });

  it('a young unresolved reservation is kept — it holds its cap slot honestly', () => {
    const v = decidePendingCreateReap({ powerState: 'creating', lastActionAt: agoMin(5) }, false, NOW, STALE);
    expect(v).toEqual({ action: 'keep', reason: 'unresolved-and-young' });
  });

  it('an ABANDONED create is still reaped once it outlives the window, landed or not', () => {
    // The window is deliberately longer than the provisioner's 10-minute budget, so this cannot be a live saga.
    expect(decidePendingCreateReap({ powerState: 'creating', lastActionAt: agoMin(31) }, false, NOW, STALE).action).toBe('reap');
    expect(decidePendingCreateReap({ powerState: 'creating', lastActionAt: agoMin(31) }, true, NOW, STALE).action).toBe('reap');
  });

  it('the boundary is not reaped: exactly at the window it is still kept', () => {
    const v = decidePendingCreateReap({ powerState: 'creating', lastActionAt: agoMin(30) }, false, NOW, STALE);
    expect(v.action).toBe('keep');
  });

  it('a timed-out row with NO landed VM still waits out the window — the LRO may yet land', () => {
    // markCreateTimedOut marks rather than deletes for exactly this reason: freeing the cap early would let the
    // org over-provision against a VM that is about to exist.
    expect(decidePendingCreateReap({ powerState: 'create-timeout', lastSeenAt: agoMin(5) }, false, NOW, STALE).action).toBe('keep');
    expect(decidePendingCreateReap({ powerState: 'create-timeout', lastSeenAt: agoMin(31) }, false, NOW, STALE).action).toBe('reap');
  });

  it('lastSeenAt wins over lastActionAt — the timeout stamp is the fresher fact', () => {
    const row = { powerState: 'create-timeout', lastSeenAt: agoMin(1), lastActionAt: agoMin(90) };
    expect(decidePendingCreateReap(row, false, NOW, STALE).action).toBe('keep');
  });

  it('a row with NO timestamp at all is treated as infinitely old, never as fresh', () => {
    // Fail-closed on the cap, not on the record: an unstamped row is a bookkeeping fault, and holding a cap slot
    // forever on the strength of a missing field is the worse of the two failures.
    const v = decidePendingCreateReap({ powerState: 'creating' }, false, NOW, STALE);
    expect(v).toEqual({ action: 'reap', reason: 'stale' });
  });
});
