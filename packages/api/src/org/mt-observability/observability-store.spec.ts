import { MongoSloTargetsRepo, sloStateId } from './observability-store';
import { GateDLiveDriftCloud, GateDLiveQuota } from './observability-ports';
import type { OrgContext } from '../org.service';

// Behavior-named tests (§2 TDD) for the M11 store layer (the merge-over-defaults + the dedupe keying) and the
// GATE-D ports (they THROW a clear contract error — never a fabricated read).

const ctx: OrgContext = { userId: 'u', orgId: 'oeng', role: 'org-admin', subtreeIds: ['oeng'] };

describe('MongoSloTargetsRepo.effectiveTargets — org config merged over MVP defaults', () => {
  function repoWith(rows: unknown[]) {
    const repo = new MongoSloTargetsRepo({} as never);
    jest.spyOn(repo, 'list').mockResolvedValue(rows as never);
    return repo;
  }

  it('returns all four kinds against the defaults when the org has no config', async () => {
    const out = await repoWith([]).effectiveTargets(ctx);
    expect(Object.keys(out).sort()).toEqual(['eviction-rate', 'reconcile-liveness', 'wake-latency', 'wake-success']);
    expect(out['wake-latency'].target).toBe(90); // the MVP default
  });

  it('overrides only the configured kind, leaving the rest at the defaults', async () => {
    const out = await repoWith([{ _id: 'wake-latency', kind: 'wake-latency', target: 45, enabled: true, unit: 'seconds', updatedAt: new Date() }]).effectiveTargets(ctx);
    expect(out['wake-latency'].target).toBe(45); // overridden
    expect(out['wake-success'].target).toBe(95); // still the default
  });

  it('ignores an unknown kind row (never a fifth phantom SLO)', async () => {
    const out = await repoWith([{ _id: 'not-a-kind', kind: 'not-a-kind', target: 1, enabled: true, unit: 'pct', updatedAt: new Date() }]).effectiveTargets(ctx);
    expect(Object.keys(out)).toHaveLength(4);
  });
});

describe('sloStateId — per-subject dedupe keys (NOT a fleet fingerprint, codex MAJOR #5)', () => {
  it('an SLO subject keys per kind', () => {
    expect(sloStateId({ sloKind: 'wake-latency' })).toBe('slo:wake-latency');
  });
  it('a drift subject keys per (accountId, boxAzureId) — distinct per box', () => {
    expect(sloStateId({ accountId: 'a1', boxAzureId: '/sub/x/vm-a' })).toBe('drift:a1:/sub/x/vm-a');
    expect(sloStateId({ accountId: 'a1', boxAzureId: '/sub/x/vm-b' })).not.toBe(sloStateId({ accountId: 'a1', boxAzureId: '/sub/x/vm-a' }));
  });
});

describe('GATE-D live-read ports — throw a clear contract error, never a fabricated read', () => {
  it('GateDLiveDriftCloud.readCloud throws an HttpException carrying the owner-gated contract error — no fake cloud read', () => {
    try {
      new GateDLiveDriftCloud().readCloud();
      throw new Error('expected a throw');
    } catch (e) {
      const body = (e as { getResponse?: () => unknown }).getResponse?.() as { error: string; code: string };
      expect(body.code).toBe('gate_d_live_read');
      expect(body.error).toMatch(/owner-gated/i);
    }
  });
  it('GateDLiveQuota.readQuota throws an HttpException carrying the owner-gated contract error — no fabricated headroom', () => {
    try {
      new GateDLiveQuota().readQuota();
      throw new Error('expected a throw');
    } catch (e) {
      const body = (e as { getResponse?: () => unknown }).getResponse?.() as { error: string; code: string };
      expect(body.code).toBe('gate_d_live_read');
      expect(body.error).toMatch(/owner-gated/i);
    }
  });
});
