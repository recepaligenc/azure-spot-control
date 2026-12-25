import { Injectable, Logger } from '@nestjs/common';
// VALUE import via the relative contract file (repo convention — @idlezero/contracts is raw-TS ESM).
import { VM_SIZE_NAME_RE } from '../../../contracts/src/m12-create-box';
import { BoundedKeyedCache } from '../common/bounded-keyed-cache';

export interface HourlyRate {
  rate: number;
  currency: string;
}

/**
 * A cached ANSWER, which may legitimately be "no rate exists" (`null`). It stays wrapped so a cached miss is
 * distinguishable from an absent key — `get()` returning the wrapper means "we asked and this is the answer".
 */
interface CachedRate {
  value: HourlyRate | null;
}

/** A Retail Prices page as it arrives: JSON from outside this process, so every field is unchecked until `readPriceList`. */
interface RetailPage {
  Items?: unknown;
  NextPageLink?: string | null;
}

/** One Retail Prices row AFTER `readPriceList`: every field a selector reads, checked and normalised exactly once. */
interface PriceRow {
  armRegionName: string; // lower-case; '' when the row does not say (a service path then refuses the list)
  serviceName: string; // trimmed; '' when the row does not say (likewise)
  armSkuName: string; // trimmed; '' on storage/network rows
  skuName: string; // trimmed, non-empty
  /** The billing meter, e.g. "P4 LRS Disk" — the only field that names a managed disk's TIER exactly. Non-empty. */
  meterName: string;
  productName: string; // trimmed, non-empty
  type: string; // lower-case: 'consumption', 'reservation', 'devtestconsumption'
  unit: string; // lower-case, spaces removed: '1hour', '1/month'
  price: number; // finite, 0..MAX_PLAUSIBLE_PRICE
  currency: string; // upper-case, non-empty
  /** `tierMinimumUnits`: the usage a price starts at. 0 = a flat price; above 0 = a higher tier of a usage-tiered meter. */
  minUnits: number;
  /** `effectiveStartDate` as epoch ms: a price is not in effect before it. */
  effectiveFrom: number;
}

/**
 * The largest price a row may carry: 1e9 per unit, three orders of magnitude above the largest real meter seen
 * (410,880, a P80 reservation, live eastus 2026-10-23). It keeps every product downstream — hours in a year × boxes —
 * finite: a JSON-legal 1e308 used to become an Infinity estimate marked "ok" (LIVE-F3 round 7, R7-04).
 */
const MAX_PLAUSIBLE_PRICE = 1e9;

/**
 * THE ONE READING of a Retail Prices list (LIVE-F3 round 7). Rounds 5, 6 and 7 each found a malformed or adversarial
 * response that some selector still turned into a confident number, because validation, classification, agreement
 * and paging each applied their own local rule. So there is now one contract, applied before ANY selection:
 *  - the list is an array, and EVERY row in it is readable — or the whole list is unusable (null). A row that cannot be
 *    read cannot be shown to be unrelated to the price being asked for, so it is never skipped (R7-05);
 *  - readable means: an object; `type`, `unitOfMeasure`, `skuName`, `meterName`, `productName`, `currencyCode`
 *    non-empty strings; `armSkuName` a string (empty on storage/network rows); `retailPrice` a finite number from 0 (a
 *    free meter is a real answer) to MAX_PLAUSIBLE_PRICE; `tierMinimumUnits` a finite number from 0;
 *    `effectiveStartDate` a date. A row that does not state its currency is never assumed to be USD (R5-01, R6-01,
 *    R7-01, R9-02);
 *  - the two names that both say what KIND of price a row is agree: `skuName` and `meterName` both end in " Spot" or
 *    neither does, and likewise for "Low Priority". The kind is then never inferred from one name failing to match
 *    (R9-01);
 *  - text is compared after trimming and ignoring case, so " Spot" and "spot " are the same word (R7-01).
 * The live lists all satisfy this: 9,414 VM rows, 202 storage rows and the 8 rows of the IP query in eastus, none
 * refused; every row carries both applicability fields, and the two kind names agree in every VM row
 * (process/review-logs/2026-10-23-disk-price/).
 */
export function readPriceList(items: unknown): PriceRow[] | null {
  if (!Array.isArray(items)) return null;
  const rows: PriceRow[] = [];
  for (const item of items) {
    const row = readRow(item);
    if (!row) return null;
    rows.push(row);
  }
  return rows;
}

function readRow(item: unknown): PriceRow | null {
  if (typeof item !== 'object' || item === null) return null;
  const o = item as Record<string, unknown>;
  const str = (k: string): string | null => (typeof o[k] === 'string' ? (o[k] as string).trim() : null);
  const [armSkuName, skuName, productName, type, unit, currency] =
    [str('armSkuName'), str('skuName'), str('productName'), str('type'), str('unitOfMeasure'), str('currencyCode')];
  // Optional text fields: absent reads as '', present-but-not-text makes the row unreadable. A service path then refuses
  // a row that does not state its region or service (`answersRequest`).
  const optional = (k: string): string | null => (o[k] === undefined ? '' : str(k));
  const [armRegionName, serviceName] = [optional('armRegionName'), optional('serviceName')];
  const meterName = str('meterName');
  if (armSkuName === null || armRegionName === null || serviceName === null
    || !skuName || !meterName || !productName || !type || !unit || !currency) return null;
  const price = o.retailPrice;
  if (typeof price !== 'number' || !Number.isFinite(price) || price < 0 || price > MAX_PLAUSIBLE_PRICE) return null;
  const minUnits = o.tierMinimumUnits;
  if (typeof minUnits !== 'number' || !Number.isFinite(minUnits) || minUnits < 0) return null;
  const effectiveFrom = isoInstant(o.effectiveStartDate);
  if (effectiveFrom === null) return null;
  // The kind of price, said twice: the two names must say the same thing (R9-01).
  if (/\sspot$/i.test(skuName) !== /\sspot$/i.test(meterName)) return null;
  if (/low\s*priority/i.test(skuName) !== /low\s*priority/i.test(meterName)) return null;
  return {
    armRegionName: armRegionName.toLowerCase(), serviceName, armSkuName, skuName, meterName, productName, price,
    type: type.toLowerCase(), unit: unit.toLowerCase().replace(/\s+/g, ''), currency: currency.toUpperCase(),
    minUnits, effectiveFrom,
  };
}

/**
 * A timestamp in the form the API uses — "2023-09-01T00:00:00Z", optionally with fractional seconds or a numeric offset
 * — as epoch ms, or null. Not `Date.parse`, which accepts "0" (the year 2000) and rolls "2026-02-30" over into March:
 * a malformed date must not count as a date that is in effect (LIVE-F3 round 11, R11-01). The calendar parts are checked
 * by building the instant and reading them back.
 */
function isoInstant(v: unknown): number | null {
  if (typeof v !== 'string') return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/.exec(v.trim());
  if (!m) return null;
  const [y, mo, d, h, mi, sec] = m.slice(1, 7).map(Number);
  const probe = new Date(Date.UTC(y, mo - 1, d, h, mi, sec));
  if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== d
    || probe.getUTCHours() !== h || probe.getUTCMinutes() !== mi || probe.getUTCSeconds() !== sec) return null;
  const offset = m[8];
  if (offset !== 'Z') {
    const [oh, om] = offset.slice(1).split(':').map(Number);
    if (oh > 23 || om > 59) return null;
  }
  const ms = Date.parse(v.trim()); // the parts are now known-valid, so this cannot be a lenient reading
  return Number.isFinite(ms) ? ms : null;
}

/** The one price a candidate set agrees on, or null: none, or two different prices or currencies — which of them bills
 *  is then not knowable from the list (R7-02). Real lists hold one row per meter and per VM size/kind (eastus,
 *  2026-10-23: 3,725 VM size/kind groups, every one a single row). */
function agreed(candidates: PriceRow[]): HourlyRate | null {
  // Applicability first (LIVE-F3 rounds 9-10). A price whose start date is still ahead is not in effect yet and is set
  // aside FIRST — a future usage tier must not suppress today's flat price (R10-02). Among what IS in effect, a usage
  // threshold above 0 means a usage-tiered meter, which no estimate here models: unknown, rather than one tier's price
  // shown as the whole price (R9-02). What remains must agree.
  const now = Date.now();
  const inEffect = candidates.filter((r) => r.effectiveFrom <= now);
  if (inEffect.length === 0 || inEffect.some((r) => r.minUnits !== 0)) return null;
  if (new Set(inEffect.map((r) => `${r.price}|${r.currency}`)).size !== 1) return null;
  return { rate: inEffect[0].price, currency: inEffect[0].currency };
}

/** What a query asked for. Every row of its answer must say so itself (LIVE-F3 round 8, R8-04). */
interface ListIdentity {
  region: string;
  serviceName: string;
  /** The product the filter named, when it named one. */
  product?: (productName: string) => boolean;
  /** The VM size the filter named, when it named one. */
  armSkuName?: string;
}

/**
 * Does EVERY row answer the question that was asked — this region, this service, this product or size, and USD? A query
 * that names no currency is answered in USD by the Retail Prices API, so a row in another currency, or a row that does
 * not state its region or service, is a response that does not match its request: the whole list is refused. This is
 * also what lets every consumer treat a returned price as USD (the spending cap, the size list's spot + on-demand pair):
 * the reader cannot return anything else (R8-03). The live lists all pass (eastus: every row eastus, its service, USD).
 */
function answersRequest(rows: PriceRow[], want: ListIdentity): boolean {
  const service = want.serviceName.toLowerCase();
  const size = want.armSkuName?.toLowerCase();
  return rows.every((r) => r.armRegionName === want.region && r.serviceName.toLowerCase() === service && r.currency === 'USD'
    && (!want.product || want.product(r.productName)) && (size === undefined || r.armSkuName.toLowerCase() === size));
}

const ENDPOINT = 'https://prices.azure.com/api/retail/prices';
const OK_TTL = 6 * 60 * 60 * 1000; // 6h for a found rate
const MISS_TTL = 30 * 60 * 1000; // 30m for a not-found (avoid hammering)
const BULK_TTL = 24 * 60 * 60 * 1000; // 1 day for a region's whole VM price map (the size list)
/**
 * When the price API cannot be read, a cached answer is served for at most this long PAST its refresh time; older is
 * "unknown" (LIVE-F10, 2026-10-23). Before, a cached price of ANY age was served as current through an outage.
 * Measured on the eastus VM list read 2026-10-23 (9,414 rows, `effectiveStartDate`): no price had taken effect in the
 * last 22 days, and the median price was 356 days old — so a price a day or two old is almost always the current one,
 * while a price of unbounded age is not. Counted from when it was READ, a served price is at most OK_TTL + this
 * (30 h) old, and a size-list price at most BULK_TTL + this (48 h). "At most", not "at least": the cache drops expired
 * entries whenever it next stores a value, so a stale fallback can disappear sooner and the answer is then "unknown".
 */
const MAX_STALE_MS = 24 * 60 * 60 * 1000;
/**
 * A failed read is not retried for this long, on every read path, so an outage does not make each request wait for the
 * read's time limit (20 s in the foreground) or start a new 90 s list read. A choice, not a measurement: at most one
 * upstream read per price per 2 minutes, however many requests wait on it; once the 2 minutes pass, the next request
 * may read again, so a recovered API is used again from then on. Within the memo's own bound:
 * it holds 5,000 keys, and past that the entry closest to expiring goes, so that one price may be read once more
 * (review round 2, R2-02) — an extra read, never a wrong price.
 */
const FAIL_TTL = 2 * 60 * 1000;
/** How far one list read may go before it is an ERROR (never a partial list): pages, and time in all. */
interface ReadLimits { pages: number; totalMs: number }
// A filtered Storage/IP/one-size list is under 100 rows per region (measured 2026-10-23): 10 pages of 1000 is ample, and
// a foreground lookup gives up after 20 s in all, not after 10 pages × 8 s.
const FOREGROUND_READ: ReadLimits = { pages: 10, totalMs: 20_000 };
// A region's whole VM list, read in the background: eastus is 9,414 rows on 10 pages (2026-10-23).
const BULK_READ: ReadLimits = { pages: 40, totalMs: 90_000 };

/**
 * The next page to read, or null at the end. The API's own link names its host WITH the port —
 * "https://prices.azure.com:443/api/retail/prices?…&$skip=1000" (live, 2026-10-23) — so it is compared as a parsed
 * URL, not as a text prefix. A link to anywhere else is an error: the server would otherwise fetch whatever URL a
 * response named (§5.1).
 */
function nextPageUrl(link: string | null | undefined): string | null {
  if (link == null || link === '') return null;
  let u: URL;
  try { u = new URL(link); } catch { throw new Error('NextPageLink is not a URL'); }
  const home = new URL(ENDPOINT);
  if (u.protocol !== home.protocol || u.hostname !== home.hostname || (u.port !== '' && u.port !== '443') || u.pathname !== home.pathname) {
    throw new Error('NextPageLink points outside the Retail Prices API');
  }
  return link;
}

/**
 * One pending operation per key: callers that arrive while it is pending share it, and the entry is removed when it
 * settles, either way. The shared operation is the WHOLE read — the upstream request AND the service's own
 * bookkeeping — so those callers get the same outcome (review round 4, R4-01: on the disk path they shared only the
 * upstream request, so a broken cache write failed the first caller while the others received a price). A caller that
 * comes after the read has STORED its answer takes it from the cache instead — possibly just before a later
 * bookkeeping step fails. That answer was really read, so it is a true price; identical outcomes for every caller are
 * not promised under a bookkeeping bug (review round 5, R5-01).
 */
function shareInFlight<T>(inFlight: Map<string, Promise<T>>, key: string, run: () => Promise<T>, whileHeld: () => T | undefined): Promise<T> {
  const pending = inFlight.get(key);
  if (pending) return pending;
  // Only once no read is pending: a recent failure holds a NEW read back and gives its answer instead (LIVE-F10). In
  // this order on every path, so a caller arriving after the outage was recorded but before the read settled still
  // shares that read (review round 6, R6-01: two paths checked the memo first).
  const held = whileHeld();
  if (held !== undefined) return Promise.resolve(held);
  const p = run().finally(() => inFlight.delete(key));
  inFlight.set(key, p);
  return p;
}

/** Per-region map: armSkuName ("Standard_<size>") → its spot + on-demand hourly rate (null when that meter is absent). */
export type RegionVmRates = Map<string, { spot: number | null; ondemand: number | null; currency: string }>;

/** Normalize an Azure region (display or arm name) to the arm region name. */
export function normalizeRegion(region: string): string {
  return region.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * Hourly Linux compute rate from the PUBLIC Azure Retail Prices API (no auth).
 * Cached per (sku, region, priority). Returns null when no rate is found.
 */
@Injectable()
export class RetailPricesService {
  private readonly logger = new Logger(RetailPricesService.name);
  /**
   * BOUNDED since 2026-07-27 (U6-MEM-1). These three caches each held a TTL and evicted NOTHING: the TTL decided
   * whether a hit was fresh, but no key was ever removed, so each map grew with every distinct key the process had
   * ever been asked about — region × SKU is in the thousands, and two of these values hold an entire region's price
   * map. `CostManagementService` in this same package already evicted correctly, which is what made these an
   * oversight rather than a decision. The per-entry TTL still depends on whether the lookup HIT (a miss is retried
   * sooner); that is now computed once at write time instead of on every read.
   */
  private readonly cache = new BoundedKeyedCache<CachedRate>({ maxKeys: 5_000 });
  // The READ Storage rows for a (product, region) — the query does NOT depend on the disk SIZE, so cache the rows and
  // select the tier per request (codex MAJOR): otherwise a caller varying only `giB` (e.g. the pre-create estimate's
  // 30..1023-GiB OS disk) forces one external Storage fetch PER size, un-cached.
  private readonly diskItemsCache = new BoundedKeyedCache<PriceRow[]>({ maxKeys: 2_000 });
  // In-flight de-dup (codex round-2): on a COLD cache, N concurrent getDiskMonthly calls for the same sku/region
  // would each fire an external fetch (the cache is only written AFTER the fetch resolves). Share the one pending
  // promise so overlapping callers collapse to a SINGLE Azure request, not N.
  private readonly diskItemsInFlight = new Map<string, Promise<PriceRow[] | null>>();
  // Region-BULK VM rates (all SKUs at once) for the size-list — one paginated fetch per region per day, so every
  // catalog size gets a price instead of only the curated SIZE_CATALOG subset (codex: SIZE_CATALOG ⊂ live catalog).
  private readonly bulkCache = new BoundedKeyedCache<RegionVmRates>({ maxKeys: 200 }); // one entry per Azure region
  private readonly bulkInFlight = new Map<string, Promise<RegionVmRates>>();
  // Keys whose last read FAILED, until FAIL_TTL passes: the next request answers from the bounded stale value (or
  // "unknown") at once instead of waiting on the same outage again (LIVE-F10).
  private readonly recentFailures = new BoundedKeyedCache<true>({ maxKeys: 5_000 });
  // In-flight de-dup for the single-price reads (`cached`): one pending read per key, removed when it settles.
  private readonly rateInFlight = new Map<string, Promise<HourlyRate | null>>();

  /**
   * Spot + on-demand hourly rate for EVERY VM SKU in a region, from ONE paginated Retail Prices bulk query (public,
   * no auth). Grouped by `armSkuName` ("Standard_<size>"); spot = the " Spot" meter, on-demand = the plain Consumption
   * hourly meter (Windows + Low-Priority excluded). Cached 1 day, in-flight de-duped, best-effort (a failure returns the
   * bounded stale map or an EMPTY one; the size list then prices its curated sizes one by one — never $0). This is what
   * lets the size list price all ~1000s of live sizes, not 18.
   */
  /**
   * NON-BLOCKING accessor for callers on a request path (the size list): returns the region's bulk price map ONLY if
   * it is already cached; otherwise returns null and WARMS the cache in the background (fire-and-forget, de-duped).
   * This is critical — the bulk fetch paginates the whole region's VM meters, so a caller must NEVER await it on a
   * foreground request (it could stall the UI for a long time). The first call falls back (curated catalog) and every
   * later call, once the warm completes, gets the full map.
   */
  regionVmRatesCached(region: string): RegionVmRates | null {
    const armRegion = normalizeRegion(region);
    const hit = this.bulkCache.get(armRegion);
    if (hit) return hit;
    this.warmRegionVmRates(region); // in the background (de-duped, and held back after a failure); never awaited here
    return this.bulkCache.peekStaleWithin(armRegion, MAX_STALE_MS) ?? null;
  }

  /**
   * Fire-and-forget refresh of a region's bulk map, for callers that do not wait for it (the accessor above, the boot
   * pre-warm). An upstream failure is already answered inside `regionVmRates`; what can still reject is a bug in this
   * service's own bookkeeping, which has no caller to reach here — so it is logged as an ERROR instead of becoming an
   * unhandled rejection, which would end the process (review round 4). Stated policy for the last step (review round 5,
   * R5-02): if the logger itself throws here, that rejection is left to Node's process-level handling — a service that
   * cannot log has nothing left to report through, and catching that silently would hide it.
   */
  warmRegionVmRates(region: string): void {
    this.regionVmRates(region).catch((e: unknown) => this.logger.error(`bulk VM rates bookkeeping failed for ${normalizeRegion(region)}: ${String(e)}`));
  }

  /** Fetch/refresh a region's bulk VM price map (paginated, bounded, cached, in-flight de-duped). Meant to run in the
   *  BACKGROUND — never awaited on a request path (callers that do not wait use `warmRegionVmRates`). Best-effort: an
   *  UPSTREAM failure caches nothing, returns the bounded stale map or an empty one, and is not retried for FAIL_TTL;
   *  a failure of the bookkeeping rejects every waiter (R4-02). A read that SUCCEEDS with no usable price is an answer: it
   *  replaces the old map for MISS_TTL, as a "not found" does on the single lookup — the size list then prices its
   *  curated sizes one by one — instead of leaving an older map in service and reading the list again on every call. */
  async regionVmRates(region: string): Promise<RegionVmRates> {
    const armRegion = normalizeRegion(region);
    const hit = this.bulkCache.get(armRegion);
    if (hit) return hit;
    return shareInFlight(this.bulkInFlight, armRegion, () => this.readBulk(armRegion), () => this.recentFailures.get(`bulk/${armRegion}`)
      ? this.bulkCache.peekStaleWithin(armRegion, MAX_STALE_MS) ?? (new Map() as RegionVmRates) : undefined);
  }

  /** The bulk read and its bookkeeping. Only an UPSTREAM failure degrades (bounded stale or empty); a failure of the
   *  bookkeeping is a bug and rejects (R4-02: it used to be caught with the upstream error and answered as a price). */
  private async readBulk(armRegion: string): Promise<RegionVmRates> {
    const failKey = `bulk/${armRegion}`;
    let map: RegionVmRates;
    try {
      map = await this.fetchRegionVmRates(armRegion);
    } catch (e) {
      this.recentFailures.set(failKey, true, Date.now() + FAIL_TTL); // recorded before it is logged (R5-03)
      this.logger.warn(`bulk VM rates failed for ${armRegion}: ${String(e)}`);
      return this.bulkCache.peekStaleWithin(armRegion, MAX_STALE_MS) ?? (new Map() as RegionVmRates);
    }
    this.bulkCache.set(armRegion, map, Date.now() + (map.size > 0 ? BULK_TTL : MISS_TTL));
    this.recentFailures.delete(failKey);
    return map;
  }

  private async fetchRegionVmRates(armRegion: string): Promise<RegionVmRates> {
    const filter = `serviceName eq 'Virtual Machines' and armRegionName eq '${armRegion}' and priceType eq 'Consumption'`;
    // NO `$top`: the Retail API's default page is 1000 and setting a SMALLER $top makes its own NextPageLink compute a
    // NEGATIVE `$top` (e.g. 100-1000 = -900) → the very next page 400s "Invalid OData parameters" (the bulk silently
    // failed → every size showed "—"). Without $top the NextPageLink is valid and ~9 pages cover a region's ~1700 SKUs.
    // A list that did not reach its end — the page or time bound ran out — is an ERROR, not a partial size list: a
    // row on an unread page could contradict a price already agreed on (R8-01). The failure is not cached as a price:
    // it is remembered for FAIL_TTL (no new read meanwhile), the size list answers from the bounded stale map or prices
    // its curated sizes one by one, and the first call after FAIL_TTL reads again.
    const rows = await this.readList(filter, { region: armRegion, serviceName: 'Virtual Machines' }, BULK_READ);
    // Grouped by ONE identity, the size name ignoring case — the same comparison the single lookup makes (R8-02).
    const bySize = new Map<string, { spellings: Set<string>; spot: PriceRow[]; ondemand: PriceRow[] }>();
    for (const r of rows) {
      const kind = vmKind(r);
      if (!kind) continue;
      const key = r.armSkuName.toLowerCase();
      const g = bySize.get(key) ?? { spellings: new Set<string>(), spot: [], ondemand: [] };
      g.spellings.add(r.armSkuName);
      g[kind].push(r);
      bySize.set(key, g);
    }
    // The SAME agreement rule as a single lookup (R7-02): it used to take the LOWEST price, while the single lookup took
    // the FIRST — two answers for one size depending on which path asked.
    const map: RegionVmRates = new Map();
    for (const g of bySize.values()) {
      // Two spellings of one size name: which one callers will look up is not knowable, so neither is listed.
      if (g.spellings.size !== 1) continue;
      const size = [...g.spellings][0];
      const spot = agreed(g.spot);
      const ondemand = agreed(g.ondemand);
      // One currency per size: a size quoted in two currencies has no single figure, so it is left out ("—") — not
      // given a currency label that would depend on which row came first.
      if (spot && ondemand && spot.currency !== ondemand.currency) continue;
      if (!spot && !ondemand) continue;
      map.set(size, { spot: spot?.rate ?? null, ondemand: ondemand?.rate ?? null, currency: (spot ?? ondemand)!.currency });
    }
    return map;
  }

  async getHourlyRate(
    sku: string,
    region: string,
    priority: 'spot' | 'ondemand',
  ): Promise<HourlyRate | null> {
    const armRegion = normalizeRegion(region);
    // Guard against OData injection — these go into a $filter string. The shared VM-size grammar admits
    // hyphenated constrained-vCPU names (real catalog sizes) while still excluding every injection shape.
    if (!VM_SIZE_NAME_RE.test(sku) || !/^[a-z0-9]+$/.test(armRegion)) return null;

    const key = `${sku}/${armRegion}/${priority}`;
    return this.cached(key, () => this.fetchRate(sku, armRegion, priority));
  }

  private async fetchRate(
    sku: string,
    armRegion: string,
    priority: 'spot' | 'ondemand',
  ): Promise<HourlyRate | null> {
    const filter = `serviceName eq 'Virtual Machines' and armRegionName eq '${armRegion}' and armSkuName eq '${sku}'`;
    // Every page, through the shared bounded reader (R7-03): this read ONE page of `$top=100` and never followed
    // NextPageLink — the defect LIVE-F3 fixed for disks, left behind here. A failure degrades to stale-or-null.
    const rows = await this.readList(filter, { region: armRegion, serviceName: 'Virtual Machines', armSkuName: sku }, FOREGROUND_READ);
    return selectRate(rows, sku, priority);
  }

  /**
   * MONTHLY managed-disk rate (Storage service) — disks bill 24/7 even while the VM is
   * deallocated, so this is the idle-cost driver (docs/DOMAIN.md §3). Returns null when
   * unknown. A tiered disk is priced at its own tier's meter (`pickDiskMonthly`); the tier
   * and meter names were checked against the live eastus price list on 2026-10-23 (LIVE-F3).
   */
  async getDiskMonthly(sku: string, giB: number, region: string): Promise<HourlyRate | null> {
    const armRegion = normalizeRegion(region);
    // Only a size that HAS a tier reaches the network: Premium SSD v2, Ultra, an unknown SKU, a size beyond the largest
    // tier and a non-finite size are unknown before any fetch. The SKU itself never enters the $filter — the product
    // text comes from the table — so an injection-shaped or prototype-key SKU has nothing to inject.
    const disk = tieredDisk(sku);
    if (!disk || !/^[a-z0-9]+$/.test(armRegion) || diskTierMeter(disk.sku, giB) === null) return null;
    const product = disk.product;
    // Fetch (and cache) the Storage items for this PRODUCT/region ONCE, then price the requested size locally — so many
    // different disk sizes in the same region share ONE external fetch (no per-GiB amplification, codex MAJOR). Keyed by
    // the product, which is all the query depends on: Premium_LRS and Premium_ZRS read the same list.
    const rows = await this.cachedDiskItems(`disk-items/${product}/${armRegion}`, async () => {
      const filter = `serviceName eq 'Storage' and armRegionName eq '${armRegion}' and contains(productName, '${product}')`;
      const wanted = product.toLowerCase();
      return this.readList(filter, { region: armRegion, serviceName: 'Storage', product: (n) => n.toLowerCase().includes(wanted) }, FOREGROUND_READ);
    });
    return rows ? selectDiskMonthly(rows, giB, disk.sku) : null;
  }

  /** Cache the raw Storage items for a sku/region (serve stale on error). Separate from `cached()` because the value
   *  is the ITEM LIST (size-independent), not a single already-priced rate. Same OK/MISS TTL policy. */
  private async cachedDiskItems(key: string, fetcher: () => Promise<PriceRow[]>): Promise<PriceRow[] | null> {
    const hit = this.diskItemsCache.get(key);
    if (hit) return hit;
    // collapse overlapping cold-cache reads for the same key onto ONE operation (codex round-2 amplification fix); a
    // read that failed moments ago is not repeated: the bounded stale list, or "unknown" (LIVE-F10)
    return shareInFlight(this.diskItemsInFlight, key, () => this.readDiskItems(key, fetcher),
      () => this.recentFailures.get(key) ? this.diskItemsCache.peekStaleWithin(key, MAX_STALE_MS) ?? null : undefined);
  }

  /** The disk-item read and its bookkeeping; only an UPSTREAM failure degrades (R4-01, as in `readRate`). */
  private async readDiskItems(key: string, fetcher: () => Promise<PriceRow[]>): Promise<PriceRow[] | null> {
    let items: PriceRow[];
    try {
      items = await fetcher();
    } catch (err) {
      this.recentFailures.set(key, true, Date.now() + FAIL_TTL); // recorded before it is logged (R5-03)
      this.logger.warn(`Retail disk-items fetch failed for ${key}: ${String(err)}`);
      return this.diskItemsCache.peekStaleWithin(key, MAX_STALE_MS) ?? null; // stale only within MAX_STALE_MS
    }
    this.recentFailures.delete(key);
    this.diskItemsCache.set(key, items, Date.now() + (items.length ? OK_TTL : MISS_TTL));
    return items;
  }

  /** HOURLY standard static public-IP rate (also bills 24/7 while attached). */
  async getPublicIpHourly(region: string): Promise<HourlyRate | null> {
    const armRegion = normalizeRegion(region);
    if (!/^[a-z0-9]+$/.test(armRegion)) return null;
    return this.cached(`ip/${armRegion}`, async () => {
      const filter = `serviceName eq 'Virtual Network' and armRegionName eq '${armRegion}' and productName eq 'IP Addresses'`;
      const rows = await this.readList(filter, { region: armRegion, serviceName: 'Virtual Network', product: (n) => n.toLowerCase() === 'ip addresses' }, FOREGROUND_READ);
      return selectIpHourly(rows);
    });
  }

  /**
   * Shared cache+degrade wrapper (serve stale on error; short TTL on a miss), with in-flight de-dup like the disk and
   * size-list reads: overlapping requests for one price share ONE read (review round 2, R2-01 — ten concurrent size
   * lists that fell back to per-size pricing made 170 external reads instead of 17). A failure of the UPSTREAM read
   * never rejects: it is answered as the bounded stale value or null. A failure of this service's own bookkeeping (the
   * logger, a cache write) is a bug and is never turned into a price: it rejects the callers sharing that read and the
   * key is freed (review round 3, R3-01). What was stored before such a failure stays stored, as `shareInFlight` says.
   * On all three read paths the outage is recorded BEFORE it is logged, so a failing logger cannot cancel the 2-minute
   * hold (review round 5, R5-03).
   */
  private async cached(key: string, fetcher: () => Promise<HourlyRate | null>): Promise<HourlyRate | null> {
    const hit = this.cache.get(key);
    if (hit) return hit.value;
    // A read that failed moments ago is not repeated: answer from the bounded stale value, or "unknown" (LIVE-F10).
    return shareInFlight(this.rateInFlight, key, () => this.readRate(key, fetcher),
      () => this.recentFailures.get(key) ? this.cache.peekStaleWithin(key, MAX_STALE_MS)?.value ?? null : undefined);
  }

  private async readRate(key: string, fetcher: () => Promise<HourlyRate | null>): Promise<HourlyRate | null> {
    let value: HourlyRate | null = null;
    try {
      value = await fetcher();
    } catch (err) {
      this.recentFailures.set(key, true, Date.now() + FAIL_TTL); // recorded before it is logged (R5-03)
      this.logger.warn(`Retail price fetch failed for ${key}: ${String(err)}`);
      return this.cache.peekStaleWithin(key, MAX_STALE_MS)?.value ?? null; // stale only within MAX_STALE_MS
    }
    this.recentFailures.delete(key);
    this.cache.set(key, { value }, Date.now() + (value ? OK_TTL : MISS_TTL));
    return value;
  }

  /**
   * Every page of a filtered price list. No `$top`, for the reason `fetchRegionVmRates` gives (a smaller `$top` breaks
   * the API's own NextPageLink). Before LIVE-F3 this read one page of `$top=100` and never followed NextPageLink, so a
   * longer list was silently cut. A list longer than the page bound is an ERROR, never a partial list to pick from:
   * the caller then serves a stale answer or "unknown".
   */
  /**
   * THE one way a price list is read (LIVE-F3 rounds 7–8): every page, within `limits`, then `readPriceList`, then
   * `answersRequest`. Any failure — HTTP, an unreadable page or row, a list longer or slower than its bound, a row that
   * does not answer this query — throws, and the caller serves its stale answer or "unknown". It never returns part.
   */
  private async readList(filter: string, want: ListIdentity, limits: ReadLimits): Promise<PriceRow[]> {
    const rows = readPriceList(await this.fetchItems(filter, limits));
    if (!rows) throw new Error('price list has a row that cannot be read');
    if (!answersRequest(rows, want)) throw new Error('price list does not answer the query (region, service, product, size or currency)');
    return rows;
  }

  private async fetchItems(filter: string, limits: ReadLimits): Promise<unknown[]> {
    let url: string | null = `${ENDPOINT}?$filter=${encodeURIComponent(filter)}`;
    const items: unknown[] = [];
    const deadline = Date.now() + limits.totalMs;
    let pages = 0;
    while (url) {
      if (pages >= limits.pages) throw new Error(`price list longer than ${limits.pages} pages`);
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`price list not read within ${limits.totalMs} ms`);
      const res: Response = await fetch(url, { signal: AbortSignal.timeout(Math.min(8000, left)) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = (await res.json()) as RetailPage;
      // EVERY page carries an Items list — an empty result is `Items: []`. A page without one is an unreadable page, and
      // the rows read before it are never certified as the whole list (R7-03).
      if (!Array.isArray(body.Items)) throw new Error('price list page has no Items list');
      items.push(...body.Items);
      url = nextPageUrl(body.NextPageLink);
      pages++;
    }
    return items;
  }
}

/**
 * Tiered managed disks — Premium SSD (P), Standard SSD (E), Standard HDD (S) — bill a flat monthly price per TIER, and
 * a disk bills at the SMALLEST tier at least as large as its provisioned size (32 GiB → P4, 33 GiB → P6). Tier sizes in
 * GiB, from Azure's disk-type size tables; Standard HDD starts at S4. Each tier has its own Retail meter, named exactly
 * `<tier> <LRS|ZRS> Disk` (live eastus list, 2026-10-23: every one of the 28 P, 28 E and 11 S meters present, once).
 */
const DISK_TIERS: ReadonlyArray<readonly [number, number]> = [
  [1, 4], [2, 8], [3, 16], [4, 32], [6, 64], [10, 128], [15, 256], [20, 512],
  [30, 1024], [40, 2048], [50, 4096], [60, 8192], [70, 16384], [80, 32767],
];

interface TieredDisk {
  /** The canonical ARM SKU name. */
  sku: string;
  /** Retail `productName` fragment for the $filter. */
  product: string;
  letter: 'P' | 'E' | 'S';
  redundancy: 'LRS' | 'ZRS';
}

/**
 * The disk SKUs that can be priced, keyed by LOWER-CASE name: ARM is not consistent about casing (`Premium_LRS` vs
 * `premium_lrs`, see storage-shape.ts), and a `Map` cannot answer for an inherited key the way an object literal does
 * for "constructor" or "__proto__". Premium SSD v2 and Ultra are deliberately absent — see `pickDiskMonthly`.
 */
const TIERED_DISK = new Map<string, TieredDisk>(
  ([
    ['Premium_LRS', 'Premium SSD', 'P', 'LRS'],
    ['Premium_ZRS', 'Premium SSD', 'P', 'ZRS'],
    ['StandardSSD_LRS', 'Standard SSD', 'E', 'LRS'],
    ['StandardSSD_ZRS', 'Standard SSD', 'E', 'ZRS'],
    ['Standard_LRS', 'Standard HDD', 'S', 'LRS'],
  ] as const).map(([sku, product, letter, redundancy]) => [sku.toLowerCase(), { sku, product, letter, redundancy }]),
);

function tieredDisk(sku: unknown): TieredDisk | null {
  return typeof sku === 'string' ? TIERED_DISK.get(sku.toLowerCase()) ?? null : null;
}

/**
 * Pure: the Retail meter that bills a tiered disk of this SKU and size, e.g. ('Premium_LRS', 32) → "P4 LRS Disk".
 * null for a SKU that is not tiered, a size beyond the largest tier, or a size that is not a positive finite number.
 * A fractional size (ARM sizes are whole GiB) rounds UP to the tier that covers it, which is how a tier is billed.
 */
export function diskTierMeter(sku: string, giB: number): string | null {
  const t = tieredDisk(sku);
  if (!t || !Number.isFinite(giB) || !(giB > 0)) return null;
  const tier = DISK_TIERS.find(([n, size]) => (t.letter !== 'S' || n >= 4) && giB <= size);
  return tier ? `${t.letter}${tier[0]} ${t.redundancy} Disk` : null;
}

/**
 * Pure: the MONTHLY price of a managed disk from Storage retail items.
 *
 * A tiered disk is priced at the Consumption meter of ITS tier and nothing else. Before LIVE-F3 (2026-10-23) this took
 * the FIRST monthly "disk" meter of the product: in eastus that is "P40 LRS Disk Mount" (13.14), a shared-disk mount fee,
 * shown as the price of a 32 GiB disk whose real price is 5.2795. Matching the meter name exactly also excludes the
 * "… Disk Mount" fees, the snapshot meters and the Reservation rows that share the tier's name. If the list ever holds
 * the tier's meter twice at DIFFERENT prices, which one bills is not knowable from the list, so the answer is unknown.
 *
 * The figure is the tier's capacity price only. Not included, and said so where the estimate is shown: Standard SSD
 * and Standard HDD transaction charges, disk bursting, shared-disk mount fees, and a performance tier set above the
 * size (a 128 GiB disk raised to P50 bills as P50).
 *
 * Any other disk type (Premium SSD v2, Ultra) is UNKNOWN: it bills per GiB-hour plus provisioned IOPS and throughput,
 * so a capacity-only figure would understate it. Unknown is shown as "—", never as a wrong number.
 */
export function pickDiskMonthly(items: readonly unknown[], giB: number, sku: string): HourlyRate | null {
  const rows = readPriceList(items);
  return rows ? selectDiskMonthly(rows, giB, sku) : null;
}
function selectDiskMonthly(rows: PriceRow[], giB: number, sku: string): HourlyRate | null {
  const meter = diskTierMeter(sku, giB)?.toLowerCase();
  if (!meter) return null;
  return agreed(rows.filter((r) => r.type === 'consumption' && r.meterName.toLowerCase() === meter && r.unit === '1/month'));
}

/** The Retail meter of a Standard static IPv4 public IP — what a box's public IP bills as (live eastus, 2026-10-23). */
const STANDARD_PUBLIC_IP_METER = 'Standard IPv4 Static Public IP';

/**
 * Pure: the HOURLY price of a Standard static public IP.
 *
 * Matched by its exact meter name, for the same reason as `pickDiskMonthly` (LIVE-F3 review, 2026-10-23). The loose
 * match it replaces looked for "ip address" in the product or SKU text of a list fetched with
 * `contains(meterName, 'IP Address')` — and in eastus that list held one row, "Standard Static IP Addresses" of the
 * "Public IP Prefix" product, which the loose match then rejected. So the public IP's price read as unknown on the live
 * system. The real row is "Standard IPv4 Static Public IP", product "IP Addresses", 0.005/hour; its DevTestConsumption
 * twin is excluded by type.
 */
export function pickIpHourly(items: readonly unknown[]): HourlyRate | null {
  const rows = readPriceList(items);
  return rows ? selectIpHourly(rows) : null;
}
function selectIpHourly(rows: PriceRow[]): HourlyRate | null {
  const meter = STANDARD_PUBLIC_IP_METER.toLowerCase();
  return agreed(rows.filter((r) => r.type === 'consumption' && r.meterName.toLowerCase() === meter && r.unit === '1hour'));
}

/**
 * Rows that are NOT the compute price of a Linux VM although they share its size name: Windows licences, and two other
 * Azure products — Cloud Services and Dedicated Host. In the live eastus list (2026-10-23) 87 sizes carried a second
 * "regular" price under "<series> Cloud Services"; the single lookup took whichever came first and the size list took the
 * lowest (R7-02). With these excluded, each of the 3,725 VM size/kind groups is exactly one row.
 */
const NOT_LINUX_VM_COMPUTE = /windows|cloud\s*services|dedicated\s*host/i;

/** Which VM price a READ row is — spot, regular (on-demand), or neither. Spot is the " Spot" suffix of `skuName`. */
function vmKind(r: PriceRow): 'spot' | 'ondemand' | null {
  if (r.type !== 'consumption' || r.unit !== '1hour' || !r.armSkuName) return null;
  if (NOT_LINUX_VM_COMPUTE.test(r.productName) || /low\s*priority/i.test(r.skuName)) return null;
  return /\sspot$/i.test(r.skuName) ? 'spot' : 'ondemand';
}

/** Pure selection of the Linux compute rate from retail items. */
export function pickRate(items: readonly unknown[], sku: string, priority: 'spot' | 'ondemand'): HourlyRate | null {
  const rows = readPriceList(items);
  return rows ? selectRate(rows, sku, priority) : null;
}
function selectRate(rows: PriceRow[], sku: string, priority: 'spot' | 'ondemand'): HourlyRate | null {
  // Select by armSkuName (reliably "Standard_<size>" — it is what the $filter queried on) rather than by an exact
  // skuName match. The Retail `skuName` format VARIES by series: newer series echo the ARM name ("Standard_D8as_v5"),
  // but B-series report "B2s" and Fsv2 report "F2s v2" — so the old `skuName === "Standard_<size>"` match silently
  // dropped B/F on-demand rates (they showed "—" despite the item being present). Spot stays identifiable by the
  // " Spot" skuName suffix (consistent across series); on-demand is the non-Spot, non-Low-Priority consumption meter.
  const size = sku.toLowerCase();
  return agreed(rows.filter((r) => r.armSkuName.toLowerCase() === size && vmKind(r) === priority));
}
