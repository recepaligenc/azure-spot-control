/**
 * Automatic retry of unfinished deletes (LIFE-1 plan Part R, AC11): back-off schedule, stop on permanent errors and
 * after 6 tries, never for failed/acknowledged operations (they are not open, so the repo never lists them), and
 * exclusion with an attempt that is running in this process (a manual Resume).
 */
import { ConflictException } from '@nestjs/common';
import type { OrgContext } from '../org.service';
import type { BoxOpDoc, BoxOpStepDoc } from '../repos/box-operations.repo';
import { BoxActivityRegistry } from './box-activity-registry';
import { BoxOperationsRetrySweep, MAX_AUTO_TRIES, RETRY_BACKOFF_MIN } from './box-operations-retry';

const ctx = { orgId: 'o1', userId: 'system:box-ops-retry', role: 'system:box-ops-retry', subtreeIds: ['o1'] } as OrgContext;
const NOW = new Date('2026-10-07T12:00:00Z');
const minutes = (n: number) => n * 60_000;

function opDoc(over: Partial<BoxOpDoc> = {}): BoxOpDoc {
  return {
    _id: 'op_1', boxId: 'b1', state: 'unknown', open: true, acknowledged: false,
    updatedAt: new Date(NOW.getTime() - minutes(10)), rev: 3,
    autoRetry: { count: 0, nextAt: null, stoppedReason: null },
    owner: { processBootId: 'p', attempt: 'a-0' },
    steps: [{ kind: 'vm', name: 'box', status: 'unknown', lastMaterial: null, notBefore: null } as unknown as BoxOpStepDoc],
    ...over,
  } as BoxOpDoc;
}

function make(due: BoxOpDoc[], over: { resume?: jest.Mock; schedule?: boolean } = {}) {
  const registry = new BoxActivityRegistry();
  const ops = {
    listDueForRetry: jest.fn(async (_c: unknown, _now: unknown, _after?: { _id: string }, _limit?: number) => due),
    scheduleRetry: jest.fn(async () => over.schedule ?? true),
    stopRetry: jest.fn(async () => undefined),
  };
  const boxOps = { resume: over.resume ?? jest.fn(async () => ({})) };
  const orgs = { listActiveOrgIds: jest.fn(async () => ['o1']) };
  const sweep = new BoxOperationsRetrySweep({ isConnected: () => true } as never, orgs as never, ops as never, registry, boxOps as never);
  return { sweep, ops, boxOps, registry };
}

describe('BoxOperationsRetrySweep (Part R)', () => {
  it('a due operation is resumed, with the try claimed FIRST and the next try 5 minutes out (back-off 2, 5, 15, …)', async () => {
    const h = make([opDoc()]);
    await h.sweep.sweepOrg(ctx, NOW);
    expect(h.ops.scheduleRetry).toHaveBeenCalledWith(ctx, 'op_1', 0, { count: 1, nextAt: new Date(NOW.getTime() + minutes(RETRY_BACKOFF_MIN[1])) }, 3);
    expect(h.boxOps.resume).toHaveBeenCalledWith(ctx, 'op_1');
    expect(h.ops.scheduleRetry.mock.invocationCallOrder[0]).toBeLessThan(h.boxOps.resume.mock.invocationCallOrder[0]);
  });

  it('the first try waits 2 minutes after the operation last changed', async () => {
    const h = make([opDoc({ updatedAt: new Date(NOW.getTime() - minutes(1)) })]);
    await h.sweep.sweepOrg(ctx, NOW);
    expect(h.boxOps.resume).not.toHaveBeenCalled();
    expect(h.ops.scheduleRetry).not.toHaveBeenCalled();
  });

  it('the back-off grows per try and caps at 120 minutes', async () => {
    for (const [count, wait] of [[1, 15], [2, 30], [3, 60], [4, 120], [5, 120]] as const) {
      const h = make([opDoc({ autoRetry: { count, nextAt: new Date(NOW.getTime() - 1), stoppedReason: null } })]);
      await h.sweep.sweepOrg(ctx, NOW);
      expect(h.ops.scheduleRetry).toHaveBeenCalledWith(ctx, 'op_1', count, { count: count + 1, nextAt: new Date(NOW.getTime() + minutes(wait)) }, 3);
    }
  });

  it('not yet due (nextAt in the future) → nothing happens', async () => {
    const h = make([opDoc({ autoRetry: { count: 2, nextAt: new Date(NOW.getTime() + minutes(3)), stoppedReason: null } })]);
    await h.sweep.sweepOrg(ctx, NOW);
    expect(h.boxOps.resume).not.toHaveBeenCalled();
  });

  it('honours Azure\'s Retry-After on a waiting step: rescheduled to it, not resumed', async () => {
    const later = new Date(NOW.getTime() + minutes(7));
    const h = make([opDoc({ steps: [{ kind: 'vm', name: 'box', status: 'unknown', lastMaterial: null, notBefore: later } as unknown as BoxOpStepDoc] })]);
    await h.sweep.sweepOrg(ctx, NOW);
    expect(h.ops.scheduleRetry).toHaveBeenCalledWith(ctx, 'op_1', 0, { count: 0, nextAt: later }, 3);
    expect(h.boxOps.resume).not.toHaveBeenCalled();
  });

  it.each([
    [{ category: 'forbidden', status: 403, code: 'AuthorizationFailed' }, /needs you \(forbidden, AuthorizationFailed\)/],
    [{ category: 'unknown', status: 409, code: 'ScopeLocked' }, /needs you/],
    [{ category: 'unknown', status: 400, code: 'InvalidParameter' }, /needs you/],
  ])('a failure only a person can fix stops the retries with the reason (%o)', async (m, reason) => {
    const step = { kind: 'nic', name: 'box-nic', status: 'failed', lastMaterial: { ...m, at: NOW }, notBefore: null } as unknown as BoxOpStepDoc;
    const h = make([opDoc({ state: 'partial-failed', steps: [{ kind: 'vm', status: 'removed' } as BoxOpStepDoc, step] })]);
    await h.sweep.sweepOrg(ctx, NOW);
    expect(h.ops.stopRetry).toHaveBeenCalledWith(ctx, 'op_1', expect.stringMatching(reason), 3);
    expect(h.boxOps.resume).not.toHaveBeenCalled();
  });

  it('a temporary failure (429) does not stop the retries', async () => {
    const step = { kind: 'nic', name: 'box-nic', status: 'unknown', lastMaterial: { category: 'network', status: 429, code: 'TooManyRequests', at: NOW }, notBefore: null } as unknown as BoxOpStepDoc;
    const h = make([opDoc({ steps: [{ kind: 'vm', status: 'removed' } as BoxOpStepDoc, step] })]);
    await h.sweep.sweepOrg(ctx, NOW);
    expect(h.ops.stopRetry).not.toHaveBeenCalled();
    expect(h.boxOps.resume).toHaveBeenCalled();
  });

  it(`after ${MAX_AUTO_TRIES} tries it stops and says so`, async () => {
    const h = make([opDoc({ autoRetry: { count: MAX_AUTO_TRIES, nextAt: new Date(NOW.getTime() - 1), stoppedReason: null } })]);
    await h.sweep.sweepOrg(ctx, NOW);
    expect(h.ops.stopRetry).toHaveBeenCalledWith(ctx, 'op_1', expect.stringMatching(/after 6 automatic tries/), 3);
    expect(h.boxOps.resume).not.toHaveBeenCalled();
  });

  it('an attempt running in THIS process (a manual Resume) is left alone', async () => {
    const h = make([opDoc()]);
    h.registry.tryBeginDelete('b1');
    await h.sweep.sweepOrg(ctx, NOW);
    expect(h.ops.scheduleRetry).not.toHaveBeenCalled();
    expect(h.boxOps.resume).not.toHaveBeenCalled();
  });

  it('a `running` operation nobody runs any more (its attempt died) IS retried — liveness is the registry, never a timestamp', async () => {
    const h = make([opDoc({ state: 'running' })]);
    await h.sweep.sweepOrg(ctx, NOW);
    expect(h.boxOps.resume).toHaveBeenCalledWith(ctx, 'op_1');
  });

  it('a try another sweep already claimed is not run twice', async () => {
    const h = make([opDoc()], { schedule: false });
    await h.sweep.sweepOrg(ctx, NOW);
    expect(h.boxOps.resume).not.toHaveBeenCalled();
  });

  it('a Resume refused as busy/finished is not an error; the sweep goes on to the next operation', async () => {
    const resume = jest.fn().mockRejectedValueOnce(new ConflictException('busy')).mockResolvedValueOnce({});
    const h = make([opDoc(), opDoc({ _id: 'op_2', boxId: 'b2' })], { resume });
    await expect(h.sweep.sweepOrg(ctx, NOW)).resolves.toBeUndefined();
    expect(resume).toHaveBeenCalledTimes(2);
  });

  it('sweepOnce never overlaps itself', async () => {
    let release!: () => void;
    const h = make([]);
    h.ops.listDueForRetry.mockImplementationOnce(() => new Promise((r) => { release = () => r([]); }));
    const first = h.sweep.sweepOnce(NOW);
    await Promise.resolve();
    await h.sweep.sweepOnce(NOW); // returns at once: the first is still running
    release();
    await first;
    expect(h.ops.listDueForRetry).toHaveBeenCalledTimes(1);
  });
});

describe('W4B-D1 round 2 — the sweep walks EVERY page, so skipped entries cannot hide a due operation', () => {
  it('150 operations with an attempt alive in this process, then one that needs a retry: it is still retried', async () => {
    const alive = Array.from({ length: 150 }, (_, i) => opDoc({ _id: `op_alive_${String(i).padStart(3, '0')}`, boxId: `alive${i}` }));
    const due = opDoc({ _id: 'op_zz_due', boxId: 'needs-retry' });
    const all = [...alive, due];
    const h = make([]);
    h.ops.listDueForRetry.mockImplementation(async (_c: unknown, _now: unknown, after?: { _id: string }, limit = 100) => {
      const start = after ? all.findIndex((o) => o._id === after._id) + 1 : 0;
      return all.slice(start, start + limit);
    });
    for (const o of alive) h.registry.tryBeginDelete(o.boxId);
    await h.sweep.sweepOrg(ctx, NOW);
    expect(h.ops.listDueForRetry).toHaveBeenCalledTimes(2);
    expect(h.boxOps.resume).toHaveBeenCalledTimes(1);
    expect(h.boxOps.resume).toHaveBeenCalledWith(ctx, 'op_zz_due');
  });
});

describe('W4B-D4 — a retry decision is bound to the REVISION it inspected (a counter, not a clock)', () => {
  it('stop and schedule carry the inspected rev (a manual Resume in between bumps it and voids them)', async () => {
    const step = { kind: 'nic', name: 'box-nic', status: 'failed', lastMaterial: { category: 'forbidden', status: 403, code: 'AuthorizationFailed', at: NOW }, notBefore: null } as unknown as BoxOpStepDoc;
    const permanent = make([opDoc({ rev: 41, state: 'partial-failed', steps: [{ kind: 'vm', status: 'removed' } as BoxOpStepDoc, step] })]);
    await permanent.sweep.sweepOrg(ctx, NOW);
    expect(permanent.ops.stopRetry).toHaveBeenCalledWith(ctx, 'op_1', expect.any(String), 41);
    const due = make([opDoc({ rev: 42 })]);
    await due.sweep.sweepOrg(ctx, NOW);
    expect(due.ops.scheduleRetry).toHaveBeenCalledWith(ctx, 'op_1', 0, expect.any(Object), 42);
  });
});
