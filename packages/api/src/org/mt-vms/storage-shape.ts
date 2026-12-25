/**
 * PURE (§3.6) — reduce a VM's disk list to the storage-cost fields the mirror stores.
 *
 * WHY THIS EXISTS, stated accurately after I got it wrong once. I planned this as "the step that fills the storage
 * fields, which was never built". That premise was FALSE: `MtCostService.syncStorage` has filled `osDiskSku`,
 * `osDiskGiB`, `dataDiskSku`, `dataDiskGiB`, `hasStaticIp` and stamped `storageSyncedAt` since the R1 cost work.
 *
 * The real gap is ONE field, and it is worse than an unfilled one — it is a field that is READ and never WRITTEN.
 * `dataDiskMixedSku` is consumed by `storagePartiality` (attribute-billing.ts:61), which marks an account's billed
 * figure PARTIAL with reason `data-disk-mixed-sku`, and by the fleet rollup's `mixedWithinAnyVm`. Nothing on the
 * sync path ever set it — `setStorageMeta` did not even accept it — so it was permanently `false`/absent.
 *
 * WHAT THAT COST. `dataDiskSku` is a REPRESENTATIVE value: the first data disk's tier priced as if it spoke for all
 * of them. When one VM's data disks span tiers — a Premium_LRS database volume beside a Standard_LRS scratch volume
 * — that single SKU under-prices the box, and the marker whose entire job is to disclose it read `false`. So the
 * surface reported a confident, quietly-low number, which is precisely the failure mode the cost work exists to
 * prevent (DOMAIN §3: never imply a figure is the whole truth when it is not).
 *
 * The input is the ALREADY-NORMALISED `VmDisk[]` the disk service returns — not a raw ARM VM. Reading the raw ARM
 * shape here would be a second, drifting copy of a mapping that already exists one layer down (§1.4).
 */
import type { VmDisk } from '@idlezero/contracts';

export interface StorageShape {
  /** `null` = no managed OS disk (an EPHEMERAL/local one) — a measurement, not "unknown". It bills nothing. */
  osDiskSku: string | null;
  osDiskGiB: number | null;
  /** The REPRESENTATIVE data-disk tier. Meaningful only alongside `dataDiskMixedSku`. */
  dataDiskSku: string | null;
  dataDiskGiB: number | null;
  /**
   * This VM's data disks span DIFFERENT tiers, so the one representative `dataDiskSku` does not speak for all of
   * them. NOTE the direction is NOT fixed: pricing every disk at the first one's tier can under- OR over-state the
   * bill depending on which disk came first (review, 2026-08-30 — an earlier comment here said "under-prices",
   * which was simply wrong). What is certain is that the figure is not trustworthy, which is what the marker says.
   */
  dataDiskMixedSku: boolean;
  /**
   * At least one data disk's TIER could not be read, so `dataDiskSku` may not represent the set even when
   * `dataDiskMixedSku` is false.
   *
   * This exists because dropping an unreadable tier and reporting `mixed: false` recreated the exact defect this
   * work set out to fix, one level down: one readable disk beside one unreadable one priced everything at the
   * readable tier and looked COMPLETE. Unknown is not evidence of a second tier — so the marker stays false — but
   * it is not evidence of a single tier either, and that had nowhere to be said.
   */
  dataDiskTierUnknown: boolean;
  /** At least one data disk's SIZE could not be read, so `dataDiskGiB` is short by an unknown amount. */
  dataDiskSizeUnknown: boolean;
}

/** A size is a positive finite number. Anything else is not a size we may bill from. */
const gib = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);
/** A tier is a non-empty string. An empty or non-string value is unreadable — never "no disk". */
const sku = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

export function readStorageShape(disks: readonly VmDisk[] | null | undefined): StorageShape {
  const rows = Array.isArray(disks) ? disks.filter((d): d is VmDisk => !!d && typeof d === 'object') : [];
  const os = rows.find((d) => d.role === 'os');

  const data = rows.filter((d) => d.role === 'data');
  const skus: string[] = [];
  let total = 0;
  let sawSize = false;
  // An unreadable field is COUNTED, not merely skipped. Skipping it silently was the original defect's shape.
  let tierUnknown = false;
  let sizeUnknown = false;
  for (const d of data) {
    const s = sku(d.sku);
    if (s) skus.push(s); else tierUnknown = true;
    const g = gib(d.sizeGiB);
    if (g !== null) { total += g; sawSize = true; } else sizeUnknown = true;
  }

  return {
    // An ephemeral OS disk has no managed disk, so no SKU and no size to price — `null` is the honest answer.
    // A MANAGED OS disk whose SKU is unreadable keeps the disk reader's own word for that, 'unknown'
    // (azure-disk.service.ts), instead of null: null beside an unreadable size is how "no OS disk" is stored, so the disk
    // vanished from every estimate (LIVE-F3 round 4, R4-02). `diskFigure('unknown', …)` is unpriceable, a visible gap.
    osDiskSku: os && !os.ephemeral ? sku(os.sku) ?? 'unknown' : null,
    osDiskGiB: os && !os.ephemeral ? gib(os.sizeGiB) : null,
    dataDiskSku: skus[0] ?? null,
    // `|| null`: zero GiB of data disk is "no data disk", and a 0 would price as a real disk of no size.
    dataDiskGiB: sawSize ? total || null : null,
    /**
     * Case-INSENSITIVELY distinct. ARM is not consistent about casing, and `Premium_LRS` vs `premium_lrs` is one
     * tier, not a mixed estate — flagging it would send an operator hunting a disk that is not there, and a marker
     * that cries wolf gets ignored exactly when it is real.
     *
     * A disk whose tier is UNREADABLE does not make the set "mixed": it is an unknown, and this marker's claim is
     * specifically that the tiers we CAN read differ. Conflating the two would let one unreadable row assert a
     * fact about the estate that nobody established.
     */
    dataDiskMixedSku: new Set(skus.map((s) => s.toLowerCase())).size > 1,
    dataDiskTierUnknown: tierUnknown,
    dataDiskSizeUnknown: sizeUnknown,
  };
}

/**
 * ONE RULE, ONE PLACE — is this VM's data-disk figure trustworthy enough to price from?
 *
 * The three markers answer different questions (do the tiers differ · is a tier unreadable · is a size unreadable)
 * and stay separate for that reason: tier uncertainty invalidates the CLASSIFICATION, size uncertainty invalidates
 * the QUANTITY, and they have different remedies. But every CONSUMER wants the same derived answer, and each one
 * re-testing the three booleans is how a consumer gets missed — which is exactly what happened twice: the markers
 * were written and the pricing paths ignored them, then the flags were added and the reconcile/billing paths
 * dropped them. A named predicate every site calls is the §1.6 "one canonical validity rule per contract".
 *
 * `true` means: do not present a number derived from `dataDiskSku`/`dataDiskGiB` as complete.
 */
export function dataDiskFigureUntrustworthy(v: {
  dataDiskMixedSku?: boolean | null;
  dataDiskTierUnknown?: boolean | null;
  dataDiskSizeUnknown?: boolean | null;
}): boolean {
  return v.dataDiskMixedSku === true || v.dataDiskTierUnknown === true || v.dataDiskSizeUnknown === true;
}

/**
 * ONE RULE for one stored disk figure — a SKU plus a size — shared by every pricer (LIVE-F3 round 2, R2-01). Each
 * pricer used to decide this locally, and they disagreed: the cost service skipped a disk with a SKU and no size, so
 * it vanished beside a priced data disk, while the hourly projection called `(no SKU, size 0)` a gap although 0 is
 * how "no data disk" is stored (`dataDiskGiB` above, and older records).
 *  - `none`        — no SKU and no size (or size 0): there is no managed disk here, a genuine $0.
 *  - `unpriceable` — a disk exists (one half is present) but cannot be priced: the other half is missing, or the
 *                    size is not a positive finite number. A pricer marks its figure incomplete, never skips it.
 *  - `priceable`   — both halves present and usable.
 */
export function diskFigure(sku: unknown, giB: unknown): 'none' | 'unpriceable' | 'priceable' {
  const hasSku = typeof sku === 'string' && sku.trim() !== '';
  if (!hasSku && (giB == null || giB === 0)) return 'none';
  if (!hasSku || typeof giB !== 'number' || !Number.isFinite(giB) || !(giB > 0)) return 'unpriceable';
  return 'priceable';
}
