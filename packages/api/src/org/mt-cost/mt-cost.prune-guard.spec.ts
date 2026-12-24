/**
 * The DESTRUCTIVE half of the cost snapshot, tested where it actually is.
 *
 * WHY THIS FILE EXISTS. The snapshot worker's own spec asserts it PASSES `null` when the org's retention setting
 * cannot be read. That tests the caller, not the consequence — and a mutation that made `snapshotOnce` prune at 90
 * on a null window passed the whole suite. Pruning is irreversible, so the branch that decides whether to prune
 * needs its own assertion at the layer that performs it.
 */
import { MtCostService } from './mt-cost.service';

function svc() {
  const pruneOlderThan = jest.fn().mockResolvedValue(undefined);
  const costRepo = {
    pruneOlderThan,
    record: jest.fn().mockResolvedValue(undefined),
    upsertRollup: jest.fn().mockResolvedValue(undefined),
    forMonth: jest.fn().mockResolvedValue([]),
    hasFinalizedForMonth: jest.fn().mockResolvedValue(false),
  };
  /**
   * Positional, matching the real constructor: vms · audit · accounts · creds · rates · seams · costRepo · disk ·
   * compute · network. `accounts.list` returns EMPTY so no cloud read is attempted — this file is about the prune
   * branch, and giving it an account would drag live Azure seams into a test that has nothing to say about them.
   */
  const s = new MtCostService(
    { list: jest.fn().mockResolvedValue([]), listByAccount: jest.fn().mockResolvedValue([]) } as never, // vms
    { append: jest.fn().mockResolvedValue(undefined) } as never, // audit
    { list: jest.fn().mockResolvedValue([]) } as never, // accounts — none ⇒ no cloud read
    {} as never, // creds
    {} as never, // rates
    { forContext: () => ({ cost: {}, azure: {} }) } as never, // seams
    costRepo as never,
    {} as never, // disk
    {} as never, // compute
    {} as never, // network
  );
  (s as never as { logger: unknown }).logger = { log: () => undefined, warn: () => undefined, error: () => undefined };
  return { s, pruneOlderThan };
}

const CTX = { orgId: 'oeng', userId: 'u', role: 'system:cost-snapshot' } as never;

describe('snapshotOnce — pruning is refused on an unknown window', () => {
  it('a NULL window prunes NOTHING — the data-loss path this guards', async () => {
    // The mutation this catches: falling back to 90 when the window is unknown. For an org that asked for 365 days
    // that silently deletes history they asked to keep, on the strength of a transient settings failure.
    const { s, pruneOlderThan } = svc();
    await s.snapshotOnce(CTX, null);
    expect(pruneOlderThan).not.toHaveBeenCalled();
  });

  it('a KNOWN window DOES prune — so the guard above cannot pass by pruning never working', async () => {
    const { s, pruneOlderThan } = svc();
    await s.snapshotOnce(CTX, 30);
    expect(pruneOlderThan).toHaveBeenCalledTimes(1);
  });

  it('the cutoff matches the window it was given, not a default', async () => {
    const { s, pruneOlderThan } = svc();
    const before = Date.now();
    await s.snapshotOnce(CTX, 365);
    const cutoff = (pruneOlderThan.mock.calls[0]?.[1] as Date).getTime();
    // ~365 days back, with a generous tolerance for the elapsed test time.
    expect(before - cutoff).toBeGreaterThan(364 * 86_400_000);
    expect(before - cutoff).toBeLessThan(366 * 86_400_000);
  });
});
