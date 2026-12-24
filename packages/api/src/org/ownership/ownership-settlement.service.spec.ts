import { SchedulerRegistry } from '@nestjs/schedule';
import { OwnershipSettlementService } from './ownership-settlement.service';

describe('ownership settlement scheduler lifecycle', () => {
  const originalEnv = process.env.NODE_ENV;
  afterEach(() => { process.env.NODE_ENV = originalEnv; });
  const make = (connected: boolean) => {
    const scheduler = new SchedulerRegistry();
    const worker = new OwnershipSettlementService({ isConnected: () => connected } as never,
      {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, scheduler, {} as never);
    const run = jest.spyOn(worker, 'runOnce').mockResolvedValue({ scanned: 0, settled: 0, blocked: 0, failed: 0 });
    return { scheduler, worker, run };
  };
  it('test bootstrap never schedules cloud reads', async () => {
    process.env.NODE_ENV = 'test'; const h = make(true);
    try { h.worker.onApplicationBootstrap(); expect(h.scheduler.getIntervals()).toEqual([]); expect(h.run).not.toHaveBeenCalled(); }
    finally { await h.worker.onModuleDestroy(); }
  });
  it('a disconnected production bootstrap stays idle', async () => {
    process.env.NODE_ENV = 'production'; const h = make(false);
    try { h.worker.onApplicationBootstrap(); expect(h.scheduler.getIntervals()).toEqual([]); expect(h.run).not.toHaveBeenCalled(); }
    finally { await h.worker.onModuleDestroy(); }
  });
  it('duplicate bootstrap starts one catch-up and one interval, and shutdown prevents delayed restart', async () => {
    process.env.NODE_ENV = 'production'; const h = make(true);
    try {
      h.worker.onApplicationBootstrap(); h.worker.onApplicationBootstrap();
      expect(h.scheduler.getIntervals()).toEqual(['ownership-settlement']);
      expect(h.run).toHaveBeenCalledTimes(1);
    } finally { await h.worker.onModuleDestroy(); }
    h.worker.onApplicationBootstrap();
    expect(h.scheduler.getIntervals()).toEqual([]);
    expect(h.run).toHaveBeenCalledTimes(1);
  });
});
