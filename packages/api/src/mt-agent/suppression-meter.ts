import {
  PROTECTED_JOB_MAX_SUPPRESSION_SEC,
  VM_PROTECTED_SUPPRESSION_CAP_SEC,
} from '../../../contracts/src/m9-1-devbox-agent';

/**
 * M9.1 — the anti-pin-forever suppression budgets (design §2.1.1 / §3.4). Two rolling-window meters per box:
 *  - per-(vmId, jobId)  ≤ PROTECTED_JOB_MAX_SUPPRESSION_SEC  — a single job's cumulative agent-asserted budget;
 *  - per-vmId (ALL jobIds) ≤ VM_PROTECTED_SUPPRESSION_CAP_SEC — THE HARD BACKSTOP (codex R2-1) so a compromised
 *    agent ROTATING jobId every tick cannot mint a fresh budget (jobId only SUBDIVIDES the VM cap, never exceeds it).
 *
 * Why TWO meters and not one clamp: a per-lease ≤60 min clamp alone does not stop a renew-every-tick loop (each
 * renewal is individually legal); a per-(vm,job) budget alone does not stop a jobId-rotation loop. The VM-level
 * cap is the rotation-proof bound. When EITHER meter is exhausted, `charge()` returns `allowed:false` and the
 * ingest treats the lease as NOT-protected (fail-open to normal idle math) until a NON-agent authority renews.
 *
 * THE METER MEASURES WALL-CLOCK COVERAGE, NOT SUMMED LEASE WINDOWS (codex MAJOR-1). Each lease renewal asserts
 * protection over the wall-clock interval `[atMs, atMs + sec*1000]`. A frequently-renewed lease OVERLAPS its own
 * previous windows, and overlapping wall-clock seconds must count ONCE — the budget is "how many wall-clock
 * seconds was this box agent-protected," not "the sum of every asserted ttl." Summing ttls would exhaust a 24h
 * budget after ~24 one-minute-spaced renewals of a 1h lease — wrongly neutralizing a REAL build that was actually
 * protected for only ~24 minutes (the worst false positive, DATAPLANE §4). Coverage accounting makes the bound
 * honest: a genuinely-continuous job is protected up to 24h of wall-clock, and ONLY a span exceeding 24h of
 * wall-clock is cut off — while a compromised renew-loop (which by definition keeps the box up across real time)
 * still hits the cap because its coverage grows with the wall-clock it pins.
 *
 * Single-process, in-memory (the §3.8 monolith stand-in — the same posture as the M9 rate limiter); a deterministic
 * injectable `now` is passed per call so it is unit-testable without wall-clock.
 *
 * THE WINDOW MUST BE LARGER THAN THE CAP (codex BLOCKER-2). If the rolling window equalled the 24h cap horizon, a
 * compromised agent could renew at the cap RATE: at the 24h boundary the oldest coverage ages out exactly as the
 * newest is added, so the windowed coverage sits forever AT the cap and the box is pinned indefinitely. By making
 * the window a multiple of the cap horizon, sustained renewal accumulates PAST the cap within the window and is
 * cut off — the cap then means "at most 24h of agent-asserted protection per WINDOW_DAYS," a hard bound a paced
 * loop cannot evade. Budget recovers only after a genuinely-long quiet period (≥ the window).
 */

/** A recorded protection interval: the wall-clock window `[startMs, endMs)` the lease asserts. */
interface Interval {
  startMs: number;
  endMs: number;
}

export interface ChargeResult {
  allowed: boolean;
  /** which meter (if any) blocked — for the diagnostic/typed error. */
  blockedBy?: 'per-job' | 'per-vm';
}

/** The rolling window — a multiple of the cap horizon so a paced cap-rate renew-loop still accumulates past the cap. */
export const SUPPRESSION_WINDOW_DAYS = 7;
const WINDOW_MS = SUPPRESSION_WINDOW_DAYS * 24 * 60 * 60_000;
// Sanity: the window MUST exceed the cap horizon, else a cap-rate loop pins forever (the codex BLOCKER-2 bug).
if (WINDOW_MS <= VM_PROTECTED_SUPPRESSION_CAP_SEC * 1000) {
  throw new Error('SuppressionMeter window must exceed the VM cap horizon (anti-pin invariant)');
}

export class SuppressionMeter {
  // vmId → jobId → intervals  AND  vmId → all intervals (kept separately so the VM meter unions across jobIds).
  private readonly byJob = new Map<string, Map<string, Interval[]>>();
  private readonly byVm = new Map<string, Interval[]>();

  /**
   * Decide whether an agent-asserted protection of `sec` seconds for (vmId, jobId) starting at `nowMs` keeps BOTH
   * meters within budget, WITHOUT recording it. "Within budget" = the WALL-CLOCK coverage (the union of all
   * in-window protection intervals INCLUDING this candidate) does not exceed the cap — overlapping renewals count
   * once. The caller decides neutralization for THIS report from `allowed`, then calls `commit()` ONLY once M9 has
   * ACCEPTED the report, so an invalid/replayed/forged report that M9 rejects never burns budget (codex MAJOR-7).
   * A non-positive `sec` consumes no budget (a benign no-op).
   */
  peek(vmId: string, jobId: string, sec: number, nowMs: number): ChargeResult {
    const seconds = normalize(sec);
    if (seconds === 0) return { allowed: true };
    const candidate: Interval = { startMs: nowMs, endMs: nowMs + seconds * 1000 };

    const jobCovered = coverageSec(withCandidate(prune(this.byJob.get(vmId)?.get(jobId) ?? [], nowMs), candidate));
    if (jobCovered > PROTECTED_JOB_MAX_SUPPRESSION_SEC) return { allowed: false, blockedBy: 'per-job' };
    const vmCovered = coverageSec(withCandidate(prune(this.byVm.get(vmId) ?? [], nowMs), candidate));
    if (vmCovered > VM_PROTECTED_SUPPRESSION_CAP_SEC) return { allowed: false, blockedBy: 'per-vm' };
    return { allowed: true };
  }

  /**
   * Record an allowed protection interval against BOTH meters (called ONLY after M9 accepted the report and the
   * lease was applied). Prunes the windowed arrays as it writes. Idempotency is the agent-token jti/M9 nonce's job —
   * a duplicate report is rejected upstream before reaching commit, so the meter is never double-charged.
   */
  commit(vmId: string, jobId: string, sec: number, nowMs: number): void {
    const seconds = normalize(sec);
    if (seconds === 0) return;
    const iv: Interval = { startMs: nowMs, endMs: nowMs + seconds * 1000 };
    const jobMap = this.byJob.get(vmId) ?? new Map<string, Interval[]>();
    const jobIvs = prune(jobMap.get(jobId) ?? [], nowMs);
    const vmIvs = prune(this.byVm.get(vmId) ?? [], nowMs);
    jobIvs.push({ ...iv });
    vmIvs.push({ ...iv });
    jobMap.set(jobId, jobIvs);
    this.byJob.set(vmId, jobMap);
    this.byVm.set(vmId, vmIvs);
  }

  /**
   * ATOMICALLY decide-and-record in ONE synchronous step (the ingest path's admission primitive). Because Node is
   * single-threaded and this never awaits, two concurrent reports cannot both peek-under-budget then both commit
   * past the cap (codex round-2 #3 — the peek/commit split's interleaving hole): the second `charge` sees the
   * first's recorded interval. The caller REFUNDs iff M9 later rejects the report (so an invalid report still burns
   * nothing). Returns whether it was admitted (an over-budget charge records NOTHING and neutralizes the lease).
   */
  charge(vmId: string, jobId: string, sec: number, nowMs: number): ChargeResult {
    const r = this.peek(vmId, jobId, sec, nowMs);
    if (r.allowed) this.commit(vmId, jobId, sec, nowMs);
    return r;
  }

  /**
   * Reverse the most-recent matching protection interval (called iff M9 REJECTED the report whose charge was
   * admitted) — so an authenticated-but-rejected report (e.g. a body≠claim 401 or a CAS-lost no-op) burns no
   * budget. Removes the newest in-window interval starting at exactly `nowMs` with the same `sec` duration from
   * BOTH meters; a no-op if none matches (idempotent / safe). Empty job/vm buckets are deleted to bound memory
   * (codex MINOR — a hostile-but-valid agent rotating jobIds on rejected reports must not leak map entries).
   */
  refund(vmId: string, jobId: string, sec: number, nowMs: number): void {
    const seconds = normalize(sec);
    if (seconds === 0) return;
    const target: Interval = { startMs: nowMs, endMs: nowMs + seconds * 1000 };

    const jobMap = this.byJob.get(vmId);
    if (jobMap) {
      const kept = removeNewest(prune(jobMap.get(jobId) ?? [], nowMs), target);
      if (kept.length === 0) jobMap.delete(jobId);
      else jobMap.set(jobId, kept);
      if (jobMap.size === 0) this.byJob.delete(vmId);
    }
    const vmKept = removeNewest(prune(this.byVm.get(vmId) ?? [], nowMs), target);
    if (vmKept.length === 0) this.byVm.delete(vmId);
    else this.byVm.set(vmId, vmKept);
  }
}

function normalize(sec: number): number {
  return Number.isFinite(sec) && sec > 0 ? Math.floor(sec) : 0;
}

/** Append the candidate interval to a copy of the in-window set (used to compute coverage INCLUDING the candidate). */
function withCandidate(intervals: Interval[], candidate: Interval): Interval[] {
  return [...intervals, candidate];
}

/**
 * The total WALL-CLOCK seconds covered by the union of the intervals (overlaps counted ONCE). This is the honest
 * "how long was the box agent-protected" measure — a frequently-renewed lease whose windows overlap accrues only
 * the real wall-clock it actually pins, not the sum of its asserted ttls (codex MAJOR-1).
 */
function coverageSec(intervals: Interval[]): number {
  if (intervals.length === 0) return 0;
  const sorted = [...intervals].sort((a, b) => a.startMs - b.startMs);
  let coveredMs = 0;
  let curStart = sorted[0].startMs;
  let curEnd = sorted[0].endMs;
  for (let i = 1; i < sorted.length; i++) {
    const iv = sorted[i];
    if (iv.startMs <= curEnd) {
      // overlapping or contiguous → extend the current merged interval
      if (iv.endMs > curEnd) curEnd = iv.endMs;
    } else {
      coveredMs += curEnd - curStart;
      curStart = iv.startMs;
      curEnd = iv.endMs;
    }
  }
  coveredMs += curEnd - curStart;
  return Math.floor(coveredMs / 1000);
}

/** Drop the NEWEST interval matching the target (start+end) — the one we just admitted — and return the kept array. */
function removeNewest(intervals: Interval[], target: Interval): Interval[] {
  for (let i = intervals.length - 1; i >= 0; i--) {
    if (intervals[i].startMs === target.startMs && intervals[i].endMs === target.endMs) {
      intervals.splice(i, 1);
      break;
    }
  }
  return intervals;
}

/** Keep only intervals whose coverage still falls inside the rolling window (an interval fully aged out is dropped). */
function prune(intervals: Interval[], nowMs: number): Interval[] {
  const cutoff = nowMs - WINDOW_MS;
  return intervals.filter((iv) => iv.endMs > cutoff);
}
