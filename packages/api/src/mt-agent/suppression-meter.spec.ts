import { SuppressionMeter, SUPPRESSION_WINDOW_DAYS } from './suppression-meter';
import {
  PROTECTED_JOB_MAX_SUPPRESSION_SEC,
  VM_PROTECTED_SUPPRESSION_CAP_SEC,
} from '../../../contracts/src/m9-1-devbox-agent';

const WINDOW_MS = SUPPRESSION_WINDOW_DAYS * 24 * 60 * 60_000;

const VM = '/subs/s/vm1';
const MIN = 60_000;

describe('SuppressionMeter (§2.1.1 / §3.4 — the anti-pin-forever budgets: per-(vm,job) AND per-vm caps)', () => {
  it('allows a protected-job lease while BOTH meters have budget', () => {
    const m = new SuppressionMeter();
    const r = m.charge(VM, 'job-a', 600, 0); // 10 min lease at t=0
    expect(r.allowed).toBe(true);
  });

  // The meter measures WALL-CLOCK coverage (codex MAJOR-1), so a pin attack must span >24h of REAL time to exhaust
  // the budget. Renew the MAX per-lease (3600s) every 30 min over a ~30h span: consecutive 1h windows spaced 30 min
  // overlap, so coverage = the ~30h wall-clock span, which crosses the 24h cap and is cut off within the 7d window.
  const TTL = 3600;
  const STEP = 30 * MIN;
  const SPAN = 30 * 60 * MIN; // 30h of wall-clock < the 7d window, so coverage crosses the 24h cap, not ages out

  it('a renew-LOOP on ONE jobId past the per-job budget → the lease is IGNORED (fail-open) (T1c)', () => {
    const m = new SuppressionMeter();
    let lastAllowed = true;
    for (let t = 0; t <= SPAN; t += STEP) lastAllowed = m.charge(VM, 'job-a', TTL, t).allowed;
    expect(lastAllowed).toBe(false); // past PROTECTED_JOB_MAX_SUPPRESSION_SEC of WALL-CLOCK the agent can't pin
    expect(PROTECTED_JOB_MAX_SUPPRESSION_SEC).toBe(86_400);
  });

  it('ROTATING jobId every tick is STILL capped by the VM-level meter (codex R2-1, the rotation-proof backstop)', () => {
    const m = new SuppressionMeter();
    let lastAllowed = true;
    let job = 0;
    // a fresh jobId every renewal — the per-job budget never exhausts, but the VM-level WALL-CLOCK cap must bind
    for (let t = 0; t <= SPAN; t += STEP) lastAllowed = m.charge(VM, `job-${job++}`, TTL, t).allowed;
    expect(lastAllowed).toBe(false); // VM_PROTECTED_SUPPRESSION_CAP_SEC binds regardless of jobId
    expect(VM_PROTECTED_SUPPRESSION_CAP_SEC).toBe(86_400);
  });

  it('a PACED cap-RATE renew-loop (3600s every hour) is STILL cut off within the window (codex BLOCKER-2)', () => {
    const m = new SuppressionMeter();
    let blockedAt = -1;
    // renew a 1h lease every 1h — at the 24h-cap boundary the loop must be blocked, NOT pinned forever (the
    // window is 7d > the 24h cap horizon, so the 24h of charges are still in-window when the 25th arrives).
    for (let h = 0; h <= 30; h++) {
      const r = m.charge(VM, 'paced', 3600, h * 60 * MIN);
      if (!r.allowed && blockedAt < 0) blockedAt = h;
    }
    expect(blockedAt).toBeGreaterThan(0);
    expect(blockedAt).toBeLessThanOrEqual(25); // cut off at/just past the 24h cap, never running indefinitely
  });

  it('a DIFFERENT box is metered independently (one box exhausting does not pin another)', () => {
    const m = new SuppressionMeter();
    for (let t = 0; t <= SPAN; t += STEP) m.charge(VM, 'job-a', TTL, t);
    expect(m.charge('/subs/s/vm2', 'job-a', TTL, SPAN).allowed).toBe(true);
  });

  it('the rolling window FORGETS old charges → budget recovers after the window elapses', () => {
    const m = new SuppressionMeter();
    let lastAllowed = true;
    for (let t = 0; t <= SPAN; t += STEP) lastAllowed = m.charge(VM, 'job-a', TTL, t).allowed;
    expect(lastAllowed).toBe(false); // exhausted
    // far past the rolling WINDOW, the old charges age out → a fresh lease can suppress again
    const wayLater = SPAN + WINDOW_MS + 10 * MIN;
    expect(m.charge(VM, 'job-a', TTL, wayLater).allowed).toBe(true);
  });

  it('a non-positive ttl is a no-op charge (no budget consumed, no error)', () => {
    const m = new SuppressionMeter();
    expect(m.charge(VM, 'job-a', 0, 0).allowed).toBe(true);
    expect(m.charge(VM, 'job-a', -5, 0).allowed).toBe(true);
  });

  // REGRESSION (codex MAJOR-1): the meter measures WALL-CLOCK suppression coverage, NOT the SUM of lease windows.
  // A legitimate protected job that renews FREQUENTLY (each renewal re-asserting the same remaining TTL) overlaps
  // its own previous lease window — overlapping seconds must be counted ONCE. Summing ttls would exhaust the 24h
  // budget after ~24 renewals of a 1h lease even though the box was actually protected for only ~24 MINUTES, then
  // wrongly stop a REAL build. The honest bound: "the box was agent-protected for at most 24h of wall-clock."
  it('a frequently-RENEWED legitimate job is metered by WALL-CLOCK coverage, not summed lease windows (codex MAJOR-1)', () => {
    const m = new SuppressionMeter();
    // renew a 1h lease every minute for 2h of wall-clock. Summed ttls = 120 × 3600 = 432,000s (5× the 24h cap),
    // which would WRONGLY neutralize a real job. Wall-clock coverage = ~2h+1h tail = well under the 24h cap.
    let lastAllowed = true;
    for (let min = 0; min <= 120; min++) lastAllowed = m.charge(VM, 'real-job', 3600, min * MIN).allowed;
    expect(lastAllowed).toBe(true); // a 2h job protected continuously must NOT be cut off — it is far under 24h
  });

  // The companion invariant the wall-clock model must STILL hold: a renew-loop spanning MORE than 24h of
  // wall-clock IS cut off (the anti-pin guarantee survives the coverage fix).
  it('continuous renewal past 24h of WALL-CLOCK is still cut off (anti-pin survives the coverage model)', () => {
    const m = new SuppressionMeter();
    let blockedAt = -1;
    for (let min = 0; min <= 30 * 60; min += 30) {
      const r = m.charge(VM, 'pin', 3600, min * MIN);
      if (!r.allowed && blockedAt < 0) blockedAt = min;
    }
    expect(blockedAt).toBeGreaterThan(0); // past ~24h of coverage the agent can no longer pin
    expect(blockedAt).toBeLessThanOrEqual(25 * 60); // ~24h, never indefinite
  });

  it('refund reverses the most-recent charge (so a rejected report burns no budget — atomic admission)', () => {
    const m = new SuppressionMeter();
    // Fill the per-job budget to EXACTLY the cap with 24 NON-overlapping 1h windows spaced 2h apart (each counts in
    // full → 24h of coverage = the 86,400s cap). The 25th charge crosses the cap → rejected. Refunding that exact
    // rejected charge must restore the headroom, proving a rejected report burns no budget (atomic admission).
    for (let i = 0; i < 24; i++) m.charge(VM, 'job-a', TTL, i * 2 * 3600_000); // 24 × 1h, 2h apart → 24h coverage
    const overflowAt = 24 * 2 * 3600_000;
    expect(m.charge(VM, 'job-a', TTL, overflowAt).allowed).toBe(false); // at the 24h cap → the 25th is rejected
    // a rejected charge records nothing; an explicit refund of it is a safe no-op AND headroom remains exhausted
    m.refund(VM, 'job-a', TTL, overflowAt);
    expect(m.peek(VM, 'job-a', TTL, overflowAt).allowed).toBe(false); // still at cap (the rejected charge was never committed)
    // now refund one genuinely-committed interval → exactly one 1h slot frees up.
    m.refund(VM, 'job-a', TTL, 0);
    expect(m.peek(VM, 'job-a', TTL, overflowAt).allowed).toBe(true); // headroom returned by the committed-charge refund
  });

  it('refund of a non-matching/absent charge is a safe no-op (idempotent)', () => {
    const m = new SuppressionMeter();
    expect(() => m.refund(VM, 'job-a', TTL, 0)).not.toThrow();
    expect(m.peek(VM, 'job-a', TTL, 0).allowed).toBe(true);
  });

  // codex MINOR: a charge that is fully refunded must leave NO empty job/vm bucket behind (a hostile-but-valid agent
  // rotating jobIds on reports M9 rejects would otherwise leak one map entry per rejected jobId — slow unbounded
  // growth). After charge+refund the internal maps are empty again.
  it('a charge fully refunded leaves no empty job/vm bucket (memory bound, codex MINOR)', () => {
    const m = new SuppressionMeter();
    m.charge(VM, 'rot-1', TTL, 0);
    m.refund(VM, 'rot-1', TTL, 0);
    const internals = m as unknown as { byJob: Map<string, unknown>; byVm: Map<string, unknown> };
    expect(internals.byJob.has(VM)).toBe(false); // the vm→jobs map entry was deleted (no empty bucket leak)
    expect(internals.byVm.has(VM)).toBe(false);
  });
});
