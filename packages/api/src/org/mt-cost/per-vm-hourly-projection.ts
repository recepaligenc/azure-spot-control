import { Logger } from '@nestjs/common';
import { BoundedKeyedCache } from '../../common/bounded-keyed-cache';
import type { HourlyRate } from '../../pricing/retail-prices.service';
import { dataDiskFigureUntrustworthy, diskFigure } from '../mt-vms/storage-shape';
import { pricingKind } from '../vm-priority';

/**
 * Where a rate-source rejection is reported. The price service answers an OUTAGE itself (stale within its bound, or
 * unknown — LIVE-F10), so a rejection reaching here is a bug in it; the component still reads "unknown", never $0,
 * but the bug is logged instead of vanishing (LIVE-F10c, from review `2026-10-23-stale-price#R5-N1`; §3.7).
 */
const log = new Logger('PerVmHourlyProjection');
/**
 * One bug repeats for every box on every pass (up to four lines per box), so each distinct failure is logged at most
 * once per 10 minutes, with a count of the repeats held back (review F10c-02). Bounded: at most 100 distinct texts.
 */
const REPORT_EVERY_MS = 10 * 60 * 1000;
const reported = new BoundedKeyedCache<{ heldBack: number }>({ maxKeys: 100 });
function reportRejected(what: string, vm: { size: string; region: string }, e: unknown): void {
  const text = String(e);
  const key = `${what}|${text}`;
  const live = reported.get(key);
  if (live) { live.heldBack += 1; return; }
  const heldBack = reported.peekStale(key)?.heldBack ?? 0; // read before `set`, which sweeps expired entries
  reported.set(key, { heldBack: 0 }, Date.now() + REPORT_EVERY_MS);
  log.error(`${what} price lookup failed for ${vm.size} in ${vm.region}: ${text}`
    + (heldBack ? ` (${heldBack} more like it in the previous 10 minutes)` : ''));
}

/** Hours in an Azure billing month the monthly disk meter prorates over (730 = 365×24/12). */
const HOURS_PER_MONTH = 730;

/** The minimal rate source the projection needs — the existing `RetailPricesService` satisfies it structurally,
 *  so the helper is decoupled from the concrete service (a narrow named seam, §3.6) and trivially fakeable. */
export interface HourlyRateSource {
  getHourlyRate(sku: string, region: string, priority: 'spot' | 'ondemand'): Promise<HourlyRate | null>;
  getDiskMonthly(sku: string, giB: number, region: string): Promise<HourlyRate | null>;
  getPublicIpHourly(region: string): Promise<HourlyRate | null>;
}

/** The per-VM cost facts the projection reads (the subset of a VmDoc it needs). All optional/nullable so an
 *  un-synced row degrades honestly to `partial`/`null` rather than implying $0. */
export interface PerVmCostFacts {
  size: string;
  region: string;
  priority: string; // read through `pricingKind`: absent = spot era, unreadable = no rate (never a guessed kind)
  storageSyncedAt?: Date | null; // the AUTHORITATIVE storage-synced flag (null = disk/IP not yet known)
  osDiskSku?: string | null;
  osDiskGiB?: number | null;
  dataDiskSku?: string | null;
  dataDiskGiB?: number | null;
  dataDiskMixedSku?: boolean | null; // a single VM's data disks span DIFFERENT tiers → the one repr. SKU misprices
  dataDiskTierUnknown?: boolean | null; // a tier we could not read → the repr. SKU may not speak for the set
  dataDiskSizeUnknown?: boolean | null; // a size we could not read → the GiB total is short
  hasStaticIp?: boolean | null; // true = a billable public IP; false = confirmed none ($0); null = unknown (not synced)
}

/**
 * The display-only per-VM $/hr projection the SaaS Boxes "$/hr" columns mirror (design/track-b/saas-backend-wiring
 * Decision A, codex fix 6). ONE shared shape, computed from the SAME Retail-Prices disk/IP/compute source the
 * `MtCostService` monthly estimate uses — extracted so the worker mirror and the cost estimate can never disagree.
 *
 * COST-HONESTY (DOMAIN §3, the crux):
 *  - `computeRatePerHr` = the RUNNING compute $/hr. UNKNOWN (Retail-Prices rate missing) → `null`, NEVER 0/"free".
 *  - `idleRatePerHr`    = the disk + public-IP $/hr that KEEPS billing on an asleep/down box. It is the WHOLE idle
 *    figure or it is `null` — a PARTIAL disk+IP number must never read as a complete idle rate. So it is `null`
 *    whenever any idle component is unknown: storage not synced, a static-IP that is unknown (`hasStaticIp == null`),
 *    a disk/IP that SHOULD price but came back null, mixed data-disk SKUs (the one representative SKU under-prices),
 *    or a currency mismatch across components.
 *  - `rateStatus`: `'ok'` (everything that should price did, one currency) · `'partial'` (some idle component is
 *    unknown → `idleRatePerHr: null`, but `computeRatePerHr` may still be known) · `'unknown'` (nothing priced).
 */
export interface PerVmHourlyProjection {
  computeRatePerHr: number | null;
  idleRatePerHr: number | null;
  rateCurrency: string | null;
  rateStatus: 'ok' | 'partial' | 'unknown';
  rateAsOf: string; // ISO — when this projection was computed (diagnosability + "unknown vs stale", §3.7)
}

const round = (n: number) => Math.round(n * 10000) / 10000; // $/hr is small — keep 4dp so a sub-cent disk rate survives

/**
 * Compute the per-VM hourly projection from the rate source + the VM's stored cost facts. Pure orchestration over
 * the rate source (which is itself bounded/timed-out and degrade-on-error) — no Azure SDK, no DB. Best-effort: a
 * rate-source method that throws is logged (`reportRejected`) and that component is unknown, so a caller in the
 * worker's best-effort projection pass can rely on a value (possibly `null`) being returned. The one exception is a
 * failure of that report itself (a broken logger): it is not caught, the same terminal policy as
 * `RetailPricesService.warmRegionVmRates` (review F10c-01).
 */
export async function perVmHourlyProjection(rates: HourlyRateSource, vm: PerVmCostFacts): Promise<PerVmHourlyProjection> {
  const rateAsOf = new Date().toISOString();
  // An unreadable priority prices NOTHING (2026-09-19): guessing on-demand would be a figure resting on a guess.
  const priority = pricingKind(vm.priority);

  // ── running compute $/hr ─────────────────────────────────────────────────────────────────────────────────────
  let compute: HourlyRate | null = null;
  try {
    compute = priority === null ? null : await rates.getHourlyRate(vm.size, vm.region, priority);
  } catch (e) {
    reportRejected('compute', vm, e);
    compute = null; // unknown, never 0 (DOMAIN §3)
  }
  const computeRatePerHr = compute ? compute.rate : null;
  // currency is anchored by whichever component first reports it; a later component in a DIFFERENT currency → partial.
  let currency: string | null = compute?.currency ?? null;

  // ── idle (disk + public IP) $/hr — the floor that bills while the box is asleep/down ─────────────────────────
  // The idle figure is the WHOLE truth or `null`. Track the running sum AND whether any idle component is missing /
  // mismatched; a single miss demotes the entire idle rate to null (`partial`), never a half-figure (DOMAIN §3).
  const storageSynced = vm.storageSyncedAt != null;
  let idleAccum = 0;
  let idleHasAny = false; // at least one idle component priced (so an all-zero box isn't reported as "$0 idle" falsely)
  let idleMissing = !storageSynced; // not synced ⇒ we DON'T know the disk/IP → partial from the start
  /**
   * A REPRESENTATIVE SKU THAT CANNOT SPEAK FOR THE SET MAKES THIS FIGURE PARTIAL — through the ONE shared rule.
   *
   * This started as an inline mixed-tier test here, then a second inline test further down covering the two newer
   * markers, which is how the same question ended up asked twice in one function with different answers. Pricing
   * every data disk at the first one's tier can under- OR over-state the bill depending on which disk came first,
   * so the honest answer is no number at all.
   */
  if (dataDiskFigureUntrustworthy(vm)) idleMissing = true;

  const addDisk = async (sku: string | null | undefined, giB: number | null | undefined): Promise<void> => {
    // Distinguish "genuinely NO managed disk" from "PARTIAL one-sided metadata" (re-review MAJOR — a falsely-COMPLETE
    // $0 idle rate is a cost-honesty leak). A SKU has a size ONLY when both halves are present:
    //  - BOTH absent (no sku AND no giB) → ephemeral/local OS or no data disk → genuinely $0, NOT a gap → skip.
    //  - EXACTLY ONE present, OR a sku with a non-positive size → we KNOW there's a disk but can't price it honestly
    //    → idleMissing (partial → idleRatePerHr null), NEVER silently $0.
    // The ONE shared rule (storage-shape.ts `diskFigure`), so this and the cost service cannot disagree again: size 0
    // with no SKU is the stored form of "no data disk", not a one-sided gap (LIVE-F3 round 2, 2026-10-23).
    const figure = diskFigure(sku, giB);
    if (figure === 'none') return; // genuinely no managed disk → genuine $0 contribution, not a gap
    if (figure === 'unpriceable') { idleMissing = true; return; } // one-sided / degenerate metadata → partial
    let r: HourlyRate | null = null;
    try {
      r = await rates.getDiskMonthly(sku!, giB!, vm.region);
    } catch (e) {
      reportRejected('disk', vm, e);
      r = null;
    }
    if (!r) { idleMissing = true; return; } // a disk that SHOULD price came back null → partial (don't imply $0)
    if (currency !== null && r.currency !== currency) { idleMissing = true; return; } // currency mismatch → partial
    currency ??= r.currency;
    idleAccum += r.rate / HOURS_PER_MONTH; // monthly meter → $/hr
    idleHasAny = true;
  };

  if (storageSynced) {
    await addDisk(vm.osDiskSku, vm.osDiskGiB); // OS disk at its own SKU (null/ephemeral → skipped, not a gap)
    await addDisk(vm.dataDiskSku, vm.dataDiskGiB); // data disks at their own SKU (priced even with an ephemeral OS)

    if (vm.hasStaticIp === true) {
      let ipr: HourlyRate | null = null;
      try {
        ipr = await rates.getPublicIpHourly(vm.region);
      } catch (e) {
        reportRejected('public IP', vm, e);
        ipr = null;
      }
      if (!ipr) idleMissing = true; // there IS an IP but we couldn't price it → partial
      else if (currency !== null && ipr.currency !== currency) idleMissing = true; // currency mismatch → partial
      else { currency ??= ipr.currency; idleAccum += ipr.rate; idleHasAny = true; } // IP rate is already $/hr
    } else if (vm.hasStaticIp == null) {
      idleMissing = true; // synced but the IP presence is unknown → partial (don't assume $0)
    }
    // vm.hasStaticIp === false → confirmed no IP → contributes genuine $0, NOT a gap.
  }

  // idle is the whole truth or null: known ONLY when synced AND nothing missing/mismatched.
  const idleKnown = storageSynced && !idleMissing;
  const idleRatePerHr = idleKnown ? round(idleAccum) : null;

  // overall status:
  //  - 'unknown' = NO usable basis AT ALL: compute is unknown AND the box isn't even storage-synced AND nothing
  //    priced — we genuinely know nothing (the UI shows `—` with no figure).
  //  - 'ok'      = compute is known AND the idle figure is whole.
  //  - 'partial' = otherwise — we know SOMETHING should price (synced, or compute known) but a component is missing,
  //    so idleRatePerHr is null. A synced box whose pricing totally FAILED is 'partial', not 'unknown': we still
  //    know it HAS a disk/IP that bills, we just couldn't price it this pass (honest, not "free").
  let rateStatus: 'ok' | 'partial' | 'unknown';
  if (computeRatePerHr === null && !storageSynced && !idleHasAny) rateStatus = 'unknown';
  else if (computeRatePerHr !== null && idleKnown) rateStatus = 'ok';
  else rateStatus = 'partial';

  return {
    computeRatePerHr: computeRatePerHr === null ? null : round(computeRatePerHr),
    idleRatePerHr,
    rateCurrency: currency,
    rateStatus,
    rateAsOf,
  };
}
