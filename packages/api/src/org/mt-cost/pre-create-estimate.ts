// VALUE import via the relative contract file (repo convention — runtime bare-specifier value require would fail).
import { COST_ESTIMATE_HOURS_PER_MONTH } from '../../../../contracts/src/m12-create-box';
import type { CostEstimateRequestV1, CostEstimateResultV1 } from '@idlezero/contracts';
import type { PerVmCostFacts, PerVmHourlyProjection } from './per-vm-hourly-projection';

/**
 * Pre-create cost estimate — the PURE core (§3.6): map the create-form config → the per-VM cost facts the shared
 * `perVmHourlyProjection` reads, then turn its $/hr projection into the two monthly figures the create wizard shows.
 * No I/O here; the service wraps these two with the (bounded, degrade-on-error) Retail-Prices source.
 *
 * COST-HONESTY (DOMAIN §3): every monthly figure is the WHOLE truth or `null` — never 0/"free". The rules live in
 * `monthlyEstimateFromHourly`; they inherit the projection's own partial/unknown semantics so the pre-create number
 * and the post-create `$/hr` columns can never diverge (ONE source of truth).
 */

const HOURS = COST_ESTIMATE_HOURS_PER_MONTH;
const round2 = (n: number) => Math.round(n * 100) / 100; // monthly $ → cents

/** The provisioner attaches Premium SSD (`Premium_LRS`) for both OS and data disks (mt-vm-provisioner.ts). */
const CREATE_DISK_SKU = 'Premium_LRS';

/**
 * Build the cost facts for a HYPOTHETICAL box the user is still configuring. Unlike a synced VM, we KNOW its disks
 * and IP from the form, so `storageSyncedAt` is stamped (the idle floor is computable) — the only unknowns are the
 * live Retail-Prices rates, which the projection already degrades honestly.
 *
 * @param now  injected so the caller controls the "as-of" clock (tests stay deterministic; §4.6).
 */
export function costFactsFromCreateConfig(req: CostEstimateRequestV1, now: Date): PerVmCostFacts {
  const hasData = req.dataDiskGb > 0;
  return {
    size: req.size,
    region: req.region,
    priority: req.priority === 'on-demand' ? 'ondemand' : 'spot', // C1: on-demand boxes are priced on-demand, not spot (codex)
    storageSyncedAt: now, // we know the disks/IP from the form, so the idle floor is computable (not "unsynced")
    osDiskSku: CREATE_DISK_SKU,
    osDiskGiB: req.osDiskGb,
    dataDiskSku: hasData ? CREATE_DISK_SKU : null, // both halves absent → genuinely no data disk ($0), not a gap
    dataDiskGiB: hasData ? req.dataDiskGb : null,
    dataDiskMixedSku: false, // a fresh box is a single uniform-SKU disk set
    // …and its shape comes from the FORM, so nothing about it is unreadable. Stated rather than left to default.
    dataDiskTierUnknown: false,
    dataDiskSizeUnknown: false,
    hasStaticIp: req.publicIp, // false → confirmed no IP ($0); true → a billable 24/7 static IP
  };
}

/**
 * Turn the $/hr projection into the create wizard's two monthly figures:
 *  - `runningMonthly` = (compute + idle) × 730 — the box billing 24/7 for a full month. It is the WHOLE bill or
 *    `null`: needs BOTH the compute rate AND a whole idle figure (a partial idle can't be summed into a truthful
 *    running total), so any unknown component demotes it to null, never a half-figure.
 *  - `idleMonthly`    = idle × 730 — the disk + public-IP floor that keeps billing while the box is asleep (compute
 *    is $0 asleep, but the box is NEVER free, DOMAIN §3). `null` whenever the projection's idle rate is null.
 */
// ACCEPTED TRADEOFF (codex MINOR, rounding): monthly = the projection's 4dp-rounded $/hr × 730, so a few-cent
// double-rounding artifact is possible (≤ ~$0.07/mo at the 0.0001 $/hr resolution). We accept it rather than fork a
// second, raw pricing path — the estimate is explicitly APPROXIMATE ("~", "spot rate, varies") and reuses the ONE
// projection so it can never drift from the post-create $/hr columns (single source of truth beats sub-cent precision).
export function monthlyEstimateFromHourly(proj: PerVmHourlyProjection): CostEstimateResultV1 {
  const idleMonthly = proj.idleRatePerHr === null ? null : round2(proj.idleRatePerHr * HOURS);
  const runningMonthly =
    proj.computeRatePerHr === null || proj.idleRatePerHr === null
      ? null
      : round2((proj.computeRatePerHr + proj.idleRatePerHr) * HOURS);
  return {
    runningMonthly,
    idleMonthly,
    currency: proj.rateCurrency,
    status: proj.rateStatus,
    asOf: proj.rateAsOf,
  };
}
