import { MtCostSnapshotService } from './mt-cost-snapshot.service';

function make(
  orgIds: string[],
  snapshotImpl?: (ctx: { orgId: string }) => Promise<void>,
  settingsImpl?: () => Promise<{ retentionDays: number }>,
) {
  const orgs = { listActiveOrgIds: jest.fn().mockResolvedValue(orgIds) };
  const cost = { snapshotOnce: jest.fn().mockImplementation(snapshotImpl ?? (async () => undefined)) };
  const scheduler = { doesExist: jest.fn(), addInterval: jest.fn(), deleteInterval: jest.fn() };
  const settings = { load: jest.fn().mockImplementation(settingsImpl ?? (async () => ({ retentionDays: 90 }))) };
  const svc = new MtCostSnapshotService(orgs as never, cost as never, scheduler as never, settings as never);
  (svc as never as { logger: unknown }).logger = { log: () => undefined, warn: () => undefined, error: () => undefined };
  return { svc, orgs, cost, settings };
}

describe('MtCostSnapshotService — per-org cost-rollup job', () => {
  it('snapshots EVERY active org with that org\'s own worker context', async () => {
    const { svc, cost } = make(['oeng', 'osales']);
    await svc.runOnce();
    expect(cost.snapshotOnce).toHaveBeenCalledTimes(2);
    expect(cost.snapshotOnce).toHaveBeenCalledWith(expect.objectContaining({ orgId: 'oeng', role: 'system:cost-snapshot' }), 90);
    expect(cost.snapshotOnce).toHaveBeenCalledWith(expect.objectContaining({ orgId: 'osales' }), 90);
  });

  it('one org\'s failure does NOT abort the others (per-org isolation)', async () => {
    const { svc, cost } = make(['obad', 'ogood'], async (ctx) => { if (ctx.orgId === 'obad') throw new Error('throttled'); });
    await expect(svc.runOnce()).resolves.toBeUndefined();
    expect(cost.snapshotOnce).toHaveBeenCalledWith(expect.objectContaining({ orgId: 'ogood' }), 90); // ran despite obad failing
  });

  it('is non-overlapping (a second runOnce while running is a no-op)', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const { svc, cost } = make(['oeng'], async () => { await gate; });
    const first = svc.runOnce();
    await svc.runOnce(); // should early-return (running guard)
    release();
    await first;
    expect(cost.snapshotOnce).toHaveBeenCalledTimes(1);
  });
});
describe('retention comes from the ORG setting, not a hard-coded window', () => {
  it('passes the org\'s own retentionDays to the pruner', async () => {
    // The defect: `snapshotOnce` always accepted this parameter and the org always had the setting — they were
    // never connected, so an org asking for a year of cost history had its snapshots DELETED at 90 days. Not a
    // wrong number on a screen: the data was gone, so nothing downstream could recover it.
    const { svc, cost } = make(['oeng'], undefined, async () => ({ retentionDays: 365 }));
    await svc.runOnce();
    expect(cost.snapshotOnce).toHaveBeenCalledWith(expect.objectContaining({ orgId: 'oeng' }), 365);
  });

  it('SNAPSHOTS BUT DOES NOT PRUNE when the setting cannot be read — a blip must not delete requested history', async () => {
    // The dangerous earlier version fell back to 90: for an org asking 365 days, a transient Mongo failure would
    // IRREVERSIBLY delete history they asked to keep. Snapshot and prune are separable, so the failure path takes
    // the data point (nothing is lost) and skips the destructive half (nothing is deleted on a guess).
    const { svc, cost } = make(['oeng'], undefined, async () => { throw new Error('mongo down'); });
    await svc.runOnce();
    expect(cost.snapshotOnce).toHaveBeenCalledWith(expect.objectContaining({ orgId: 'oeng' }), null);
  });

  it.each([0, -5, Number.NaN, 1.5, 90.7])('an unusable stored value (%s) prunes NOTHING rather than guessing a window', async (bad) => {
    // `1.5` is the one that shows why INTEGER matters and not merely `>= 1`: a 36-hour window would delete almost
    // every snapshot, and it is exactly what a corrupt or hand-edited value looks like.
    const { svc, cost } = make(['oeng'], undefined, async () => ({ retentionDays: bad as number }));
    await svc.runOnce();
    expect(cost.snapshotOnce).toHaveBeenCalledWith(expect.anything(), null);
  });

  it('CLAMPS an enormous value so one org cannot grow its collections without bound', async () => {
    const { svc, cost } = make(['oeng'], undefined, async () => ({ retentionDays: 999_999 }));
    await svc.runOnce();
    expect(cost.snapshotOnce).toHaveBeenCalledWith(expect.anything(), 3650);
  });

  it('reads retention PER ORG — one org\'s setting never applies to another', async () => {
    const perOrg: Record<string, number> = { oeng: 365, osales: 30 };
    const settings = { load: jest.fn().mockImplementation(async (ctx: { orgId: string }) => ({ retentionDays: perOrg[ctx.orgId] })) };
    const orgs = { listActiveOrgIds: jest.fn().mockResolvedValue(['oeng', 'osales']) };
    const cost = { snapshotOnce: jest.fn().mockResolvedValue(undefined) };
    const svc = new MtCostSnapshotService(orgs as never, cost as never, { doesExist: jest.fn(), addInterval: jest.fn(), deleteInterval: jest.fn() } as never, settings as never);
    (svc as never as { logger: unknown }).logger = { log: () => undefined, warn: () => undefined, error: () => undefined };
    await svc.runOnce();
    expect(cost.snapshotOnce).toHaveBeenCalledWith(expect.objectContaining({ orgId: 'oeng' }), 365);
    expect(cost.snapshotOnce).toHaveBeenCalledWith(expect.objectContaining({ orgId: 'osales' }), 30);
  });
});

