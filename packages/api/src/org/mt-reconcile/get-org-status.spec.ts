import { MtReconcileService } from './mt-reconcile.service';

// Behavior-named tests (§2) for M11's new per-org reconcile-liveness seam (design §1/§4.1). It must report a
// TENANT-safe slice (this org only), be `anchored:false` before the first pass (→ M11 'unknown', no false
// healthy), and surface `stalled` from the pure assessStall — never a single global green/red.

function svc(): MtReconcileService {
  // The service only needs its OWN state for getOrgStatus; deps are unused on this read path.
  const s = new MtReconcileService(
    {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never,
    {} as never, {} as never, {} as never, {} as never, // idle + rates + settingsRepo + admissions — unused on the getOrgStatus read path
    {} as never, {} as never, // LIFE-1 registry + delete journal — unused on the read path
    {} as never, // heartbeatRepo — unused on the getOrgStatus read path
    {} as never, // ownership registry — unused on the read path
  );
  return s;
}

describe('MtReconcileService.getOrgStatus — per-org reconcile-liveness seam', () => {
  it('is unanchored before any pass (boot grace → M11 reports unknown, not a false healthy)', () => {
    const out = svc().getOrgStatus('oeng');
    expect(out.anchored).toBe(false);
    expect(out.stalled).toBe(false); // boot grace — nothing to measure from yet
  });

  it('reports a clean per-org slice after an error-free pass', () => {
    const s = svc();
    // simulate a completed pass for this org
    (s as unknown as { lastRunAtMs: number; bootedAtMs: number; perOrg: Map<string, unknown> }).lastRunAtMs = Date.now();
    (s as unknown as { bootedAtMs: number }).bootedAtMs = Date.now();
    (s as unknown as { perOrg: Map<string, unknown> }).perOrg.set('oeng', { lastRunAt: new Date().toISOString(), ok: true, accounts: 1, vms: 1, errors: [], consecutiveFailures: 0 });
    const out = s.getOrgStatus('oeng');
    expect(out.anchored).toBe(true);
    expect(out.ok).toBe(true);
    expect(out.consecutiveFailures).toBe(0);
    expect(out.stalled).toBe(false);
  });

  it('surfaces a failing streak for this org (drives M11 degraded)', () => {
    const s = svc();
    (s as unknown as { lastRunAtMs: number; bootedAtMs: number }).lastRunAtMs = Date.now();
    (s as unknown as { bootedAtMs: number }).bootedAtMs = Date.now();
    (s as unknown as { perOrg: Map<string, unknown> }).perOrg.set('oeng', { lastRunAt: new Date().toISOString(), ok: false, accounts: 1, vms: 0, errors: ['acct: down'], consecutiveFailures: 3 });
    const out = s.getOrgStatus('oeng');
    expect(out.ok).toBe(false);
    expect(out.consecutiveFailures).toBe(3);
  });

  it('reports stalled when no pass has completed in ~3 intervals (pure assessStall)', () => {
    const s = svc();
    const longAgo = Date.now() - 30 * 60_000; // 30 min ago — well past 3× the default 60s interval + 3-min floor
    (s as unknown as { lastRunAtMs: number; bootedAtMs: number }).lastRunAtMs = longAgo;
    (s as unknown as { bootedAtMs: number }).bootedAtMs = longAgo;
    (s as unknown as { perOrg: Map<string, unknown> }).perOrg.set('oeng', { lastRunAt: new Date(longAgo).toISOString(), ok: true, accounts: 1, vms: 1, errors: [], consecutiveFailures: 0 });
    expect(s.getOrgStatus('oeng').stalled).toBe(true);
  });

  it('an org with NO slice yet is unanchored (never reports another org slice)', () => {
    const s = svc();
    (s as unknown as { lastRunAtMs: number; bootedAtMs: number }).lastRunAtMs = Date.now();
    (s as unknown as { bootedAtMs: number }).bootedAtMs = Date.now();
    (s as unknown as { perOrg: Map<string, unknown> }).perOrg.set('oother', { lastRunAt: new Date().toISOString(), ok: false, accounts: 1, vms: 0, errors: ['x'], consecutiveFailures: 5 });
    const out = s.getOrgStatus('oeng'); // a DIFFERENT org
    expect(out.anchored).toBe(false); // no slice for oeng → unknown; oother's failing streak is NOT leaked
    expect(out.consecutiveFailures).toBe(0);
  });
});
