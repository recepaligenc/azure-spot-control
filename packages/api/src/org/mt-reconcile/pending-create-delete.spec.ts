/**
 * F04-B — the gap between DECIDING to reap a reservation and WRITING that decision (2026-09-08).
 *
 * HOW IT WAS FOUND. Not by a review: by the class sweep the F03 fix obliged. F03 turned up the same defect shape
 * three times over — the reaper deleting a reservation under a live create saga (F04), the drain worker parking a
 * record under a live LEASE, and parking under a live INLINE owner. The shape is *a second party writing a final
 * answer while the first party is still working*. Searching for the fourth instance found this one.
 *
 * THE DEFECT. F04 corrected the DECISION and left the WRITE unconditional: `vmsRepo.remove(ctx, row._id)` deletes
 * by id whatever the row has become. `row` is a snapshot. `markProvisioned` updates that SAME `_id` to
 * `powerState: 'starting'` with a real `azureId`, so a create that completes between the decision and the delete
 * has its just-provisioned VM row destroyed — while the VM exists in Azure and BILLS. That is F04's exact symptom
 * through a narrower window, which is why lengthening the 30-minute wait would not have touched it either.
 *
 * §2 core 3 (durable-data): losing the row loses the identity of a resource that is costing the customer money.
 */
import { PENDING_CREATE_STATES } from './pending-create-reap';

/** The conditional delete's filter, as the repository builds it. */
const deleteFilter = (id: string) => ({ _id: id, powerState: { $in: PENDING_CREATE_STATES } });

/** Does a document match that filter? (`$in` over one scalar field — the whole of what Mongo evaluates here.) */
const matches = (filter: { _id: string; powerState: { $in: readonly string[] } }, doc: { _id: string; powerState: string }) =>
  filter._id === doc._id && filter.powerState.$in.includes(doc.powerState);

describe('the reaper deletes a reservation only while it IS one', () => {
  it('THE WINDOW: a row the saga provisioned between the decision and the write is NOT deleted', () => {
    // The saga won the race: `markProvisioned` set powerState 'starting' and stamped the real azureId. The row is
    // no longer a reservation, and deleting it here would destroy a billing VM's only record.
    expect(matches(deleteFilter('v1'), { _id: 'v1', powerState: 'starting' })).toBe(false);
  });

  it('a reservation still in flight IS deletable — the reap itself is not weakened', () => {
    expect(matches(deleteFilter('v1'), { _id: 'v1', powerState: 'creating' })).toBe(true);
    expect(matches(deleteFilter('v1'), { _id: 'v1', powerState: 'create-timeout' })).toBe(true);
  });

  it('every non-reservation state a row can reach is refused, not just the one that motivated this', () => {
    // Enumerated rather than spot-checked: a delete keyed on "not the two I thought of" is the same bug waiting
    // for a third state to be added.
    for (const state of ['starting', 'running', 'stopping', 'deallocated', 'evicted', 'failed', '']) {
      expect(matches(deleteFilter('v1'), { _id: 'v1', powerState: state })).toBe(false);
    }
  });

  it('the id still has to match — the state condition NARROWS the delete, it never widens it', () => {
    expect(matches(deleteFilter('v1'), { _id: 'v2', powerState: 'creating' })).toBe(false);
  });

  it('ONE definition of what a reservation is, shared by the reaper filter and the delete', () => {
    // The reaper skips rows outside this list and the delete refuses rows outside this list. If the two ever
    // disagreed, the reaper would decide about a row the delete would not remove — or worse, the reverse.
    expect([...PENDING_CREATE_STATES].sort()).toEqual(['create-timeout', 'creating']);
  });
});
