/**
 * U6 — the outbox backlog watcher.
 *
 * These tests exist because the previous round's claim ("the backlog is visible") was FALSE: the probe had no
 * caller. So what is pinned here is not the probe's arithmetic (that is `outbox-lifecycle.spec.ts`) but the thing
 * that makes the claim true — that something actually asks, on every org, and reacts to the answer.
 */
import { OutboxBacklogWatcherService, defaultOutboxBacklogThresholds } from './outbox-backlog.watcher';

type Backlog = { pending: number; oldestPendingAgeMs: number | null };

function harness(opts: {
  orgs?: string[];
  backlog?: (orgId: string) => Promise<Backlog>;
  connected?: boolean;
  warnAgeMs?: number;
  warnDepth?: number;
}) {
  const asked: string[] = [];
  const warns: string[] = [];
  const errors: string[] = [];
  const svc = new OutboxBacklogWatcherService(
    { isConnected: () => opts.connected ?? true } as never,
    { listActiveOrgIds: async () => opts.orgs ?? ['oA'] } as never,
    {
      outboxBacklog: async (scope: { orgId: string }) => {
        asked.push(scope.orgId);
        return (await opts.backlog?.(scope.orgId)) ?? { pending: 0, oldestPendingAgeMs: null };
      },
    } as never,
    { doesExist: () => false, addInterval: () => undefined, deleteInterval: () => undefined } as never,
    { warnAgeMs: opts.warnAgeMs ?? 3_600_000, warnDepth: opts.warnDepth ?? 1_000 },
  );
  (svc as never as { logger: unknown }).logger = {
    log: () => undefined,
    warn: (m: string) => warns.push(m),
    error: (m: string) => errors.push(m),
  };
  return { svc, asked, warns, errors };
}

describe('OutboxBacklogWatcherService', () => {
  it('asks EVERY active org — this is the caller whose absence made the earlier claim an overclaim', async () => {
    const h = harness({ orgs: ['oA', 'oB', 'oC'] });
    const seen = await h.svc.runOnce();
    expect(h.asked).toEqual(['oA', 'oB', 'oC']);
    expect(seen.map((s) => s.orgId)).toEqual(['oA', 'oB', 'oC']);
  });

  it('scopes each probe to that org — never one org’s scope reused for another', async () => {
    const h = harness({ orgs: ['oA', 'oB'] });
    await h.svc.runOnce();
    expect(new Set(h.asked).size).toBe(2);
  });

  it('stays quiet on a healthy backlog', async () => {
    const h = harness({ backlog: async () => ({ pending: 3, oldestPendingAgeMs: 5_000 }) });
    const [seen] = await h.svc.runOnce();
    expect(seen.level).toBe('ok');
    expect(h.warns).toEqual([]);
  });

  it('WARNS on an old oldest-row even when the depth is tiny — age is the signal a relay has died', async () => {
    const h = harness({ backlog: async () => ({ pending: 2, oldestPendingAgeMs: 48 * 3_600_000 }) });
    const [seen] = await h.svc.runOnce();
    expect(seen.level).toBe('warn');
    expect(h.warns[0]).toMatch(/OLD/);
    expect(h.warns[0]).toMatch(/oldestPendingAgeMs=172800000/);
  });

  it('WARNS on depth even when everything is recent', async () => {
    const h = harness({ backlog: async () => ({ pending: 50_000, oldestPendingAgeMs: 1_000 }) });
    const [seen] = await h.svc.runOnce();
    expect(seen.level).toBe('warn');
    expect(h.warns[0]).toMatch(/DEEP/);
  });

  it('reports an unknown age as unknown, never as healthy-looking zero', async () => {
    const h = harness({ backlog: async () => ({ pending: 5, oldestPendingAgeMs: null }) });
    const [seen] = await h.svc.runOnce();
    expect(seen.oldestPendingAgeMs).toBeNull();
    expect(seen.level).toBe('ok'); // unknown age cannot trip the AGE rule — depth still can
  });

  it('one org’s failure never stops the sweep, and is logged rather than swallowed', async () => {
    const h = harness({
      orgs: ['oA', 'oB', 'oC'],
      backlog: async (o) => {
        if (o === 'oB') throw new Error('probe exploded');
        return { pending: 1, oldestPendingAgeMs: 1 };
      },
    });
    const seen = await h.svc.runOnce();
    expect(h.asked).toEqual(['oA', 'oB', 'oC']); // oC was still reached
    expect(seen.map((s) => s.orgId)).toEqual(['oA', 'oC']);
    expect(h.errors[0]).toMatch(/oB/);
  });

  it('is inert while Mongo is down (coexistence — it must not spam a disconnected boot)', async () => {
    const h = harness({ connected: false });
    expect(await h.svc.runOnce()).toEqual([]);
    expect(h.asked).toEqual([]);
  });

  it('does not overlap itself', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const h = harness({ orgs: ['oA'], backlog: async () => { await gate; return { pending: 1, oldestPendingAgeMs: 1 }; } });
    const first = h.svc.runOnce();
    const second = await h.svc.runOnce(); // must return immediately, not queue a second sweep
    expect(second).toEqual([]);
    release();
    await first;
    expect(h.asked).toEqual(['oA']);
  });

  it('the shipped thresholds are sane and env-overridable', () => {
    const d = defaultOutboxBacklogThresholds();
    expect(d.warnAgeMs).toBe(3_600_000);
    expect(d.warnDepth).toBe(1_000);
    process.env.MT_OUTBOX_WARN_DEPTH = '7';
    expect(defaultOutboxBacklogThresholds().warnDepth).toBe(7);
    delete process.env.MT_OUTBOX_WARN_DEPTH;
  });
});
