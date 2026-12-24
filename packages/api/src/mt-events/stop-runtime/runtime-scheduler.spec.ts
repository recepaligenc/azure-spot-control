import { Logger, ServiceUnavailableException } from '@nestjs/common';
import { StopRuntimeScheduler } from './runtime-scheduler';
import { StopRuntimeWorker } from './runtime-worker';

describe('Durable scheduler failure diagnostics', () => {
  afterEach(() => jest.restoreAllMocks());
  function harness() {
    const orgs = { listOrgIdsPage: jest.fn().mockResolvedValue(['org']) };
    const store = { ensureProvisioned: jest.fn().mockResolvedValue(undefined), for: jest.fn() };
    const runtime = new StopRuntimeScheduler({ enabled: true } as never, { isConnected: () => true } as never,
      store as never, orgs as never, {} as never);
    const log = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    return { runtime, orgs, store, log };
  }
  it('refuses raw durable data through the real production init hook before a legacy writer can boot', async () => {
    const before = process.env.NODE_ENV;
    const store = { for: () => ({ collection: (name: string) => ({
      findOne: async () => name === 'stop_evidence' ? { _id: 'raw-capture' } : null,
    }) }) };
    const runtime = new StopRuntimeScheduler({ enabled: false } as never, { isConnected: () => true } as never,
      store as never, { listOrgIdsPage: async () => ['org'] } as never, {} as never);
    try {
      process.env.NODE_ENV = 'production';
      await expect(runtime.onModuleInit()).rejects.toThrow('reviewed rollback migration');
      expect(runtime.getStatus()).toMatchObject({ armed: false, running: false });
    } finally {
      if (before === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = before;
    }
  });
  it.each(['organizations', 'provision', 'projection'] as const)(
    'identifies %s without logging attacker-controlled error names, messages or stacks, then permits retry', async phase => {
      const h = harness();
      const error = new ServiceUnavailableException('private provider payload');
      error.name = 'private credential in a provider-controlled error name';
      error.stack = 'private stack';
      const drain = jest.spyOn(StopRuntimeWorker.prototype, 'drain');
      if (phase === 'organizations') h.orgs.listOrgIdsPage.mockRejectedValueOnce(error);
      if (phase === 'provision') h.store.ensureProvisioned.mockRejectedValueOnce(error);
      if (phase === 'projection') drain.mockRejectedValueOnce(error);
      await h.runtime.runOnce();
      expect(h.runtime.getStatus()).toMatchObject({ running: false, lastOutcome: 'error', lastRunAt: expect.any(String) });
      expect(h.log).toHaveBeenCalledWith(`Durable stop pass failed in ${phase}; pending work retained`);
      expect(JSON.stringify(h.log.mock.calls)).not.toContain('private');
      // The failed pass releases its in-flight guard; another pass can discover work.
      h.orgs.listOrgIdsPage.mockResolvedValue([]);
      await h.runtime.runOnce();
      expect(h.runtime.getStatus()).toMatchObject({ running: false, lastOutcome: 'idle' });
    });
});
