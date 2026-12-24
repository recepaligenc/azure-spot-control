import { StopRuntimeWorker } from './runtime-worker';

describe('Stop runtime elapsed budget', () => {
  it('counts provisioning time and returns budget-exhausted without starting work after the deadline', async () => {
    const store = {
      ensureProvisioned: jest.fn(async () => { await new Promise(resolve => setTimeout(resolve, 15)); }),
      for: jest.fn(),
    };
    const worker = new StopRuntimeWorker(store as never, {} as never);
    const ctx = { orgId: 'budget', userId: 'fixture', role: 'org-admin' as const, subtreeIds: ['budget'] };
    expect(await worker.drain(ctx, 'worker', { maxSteps: 128, maxDurationMs: 1 }))
      .toEqual({ outcome: 'budget-exhausted', steps: 0 });
    expect(store.for).not.toHaveBeenCalled();
  });
});
