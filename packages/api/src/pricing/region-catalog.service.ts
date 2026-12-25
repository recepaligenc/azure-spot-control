import { Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { RegionListV1, RegionV1 } from '@idlezero/contracts';
// VALUE import via the relative contract file (repo convention — runtime bare-specifier value require would fail).
import { REGION_CACHE_TTL_MS } from '../../../contracts/src/m17-regions';
import { MongoService } from '../mongo/mongo.service';
import { MongoAccountsRepo } from '../org/repos/accounts.repo';
import type { OrgContext } from '../org/org.service';
import { AZURE_REGIONS, staticFallbackRegions, type AzureRegionsPort } from './azure-regions';
import { trustedScopeFromContext } from '../org/trusted-org-scope';

interface CacheDoc { _id: string; regions: RegionV1[]; fetchedAt: string }
const REGISTRY = 'vm_region_catalog';
const STATIC_NOTE = 'Live Azure regions are unavailable here (no cloud credential / unreachable) — showing a built-in subset. Connect an account with a valid credential for the subscription’s full region list.';
const STALE_NOTE = 'Live Azure is temporarily unreachable — showing the last cached region list.';

/**
 * M17 region catalog — serves the subscription's deployable regions from a 1-DAY CACHE (owner rule, matching the SKU
 * catalog), refreshing from Azure when stale. Cache key is the subscriptionId (the region list is objective for a
 * subscription; no tenant secret is cached). Honest fallbacks (stale cache, then the static subset) labelled via
 * source/note so a fallback is never presented as the live truth.
 */
@Injectable()
export class RegionCatalogService {
  private readonly logger = new Logger(RegionCatalogService.name);
  constructor(
    private readonly mongo: MongoService,
    private readonly accounts: MongoAccountsRepo,
    @Inject(AZURE_REGIONS) private readonly regions: AzureRegionsPort,
  ) {}

  /** Overridable clock (spied in unit tests; not a global Date mock — §4.6). */
  protected nowMs(): number { return Date.now(); }

  private cache() { return this.mongo.registryCollection<CacheDoc>(REGISTRY); }

  async list(ctx: OrgContext, accountId: string): Promise<RegionListV1> {
    const acct = await this.accounts.get(ctx, accountId); // org-scoped: a cross-org id is simply absent → 404
    if (!acct) throw new NotFoundException('account not found');
    const key = acct.subscriptionId;
    const now = this.nowMs();

    const cached = (await this.cache().findOne({ _id: key })) as CacheDoc | null;
    // A cache entry is only USABLE when it holds a non-empty region array — an empty/corrupt doc (e.g. written by a
    // pre-validation version) must NEVER be served as authoritative, nor as the stale fallback (codex M17 r2 MAJOR).
    const cachedUsable = !!cached && Array.isArray(cached.regions) && cached.regions.length > 0;
    if (cachedUsable && now - new Date(cached!.fetchedAt).getTime() < REGION_CACHE_TTL_MS) {
      return { v: 1, source: 'cache', fetchedAt: cached!.fetchedAt, note: '', regions: cached!.regions };
    }

    // FETCH + VALIDATE (only a fetch/validation failure enters the stale/static cascade — a successful-but-unwritable
    // cache must NOT discard live data, codex M17 #2). An EMPTY live list is treated as unavailable (a malformed 200 or
    // an all-filtered map must never be cached as authoritative "azure-live" — else every create is rejected, #1).
    let regions: RegionV1[];
    try {
      regions = await this.regions.listRegions({ scope: trustedScopeFromContext(ctx), account: acct });
      if (regions.length === 0) throw new Error('empty region list');
    } catch (e) {
      this.logger.warn(`region list failed for ${key}: ${String(e)}`);
      if (cachedUsable) return { v: 1, source: 'cache', fetchedAt: cached!.fetchedAt, note: STALE_NOTE, regions: cached!.regions };
      return { v: 1, source: 'static-fallback', fetchedAt: new Date(now).toISOString(), note: STATIC_NOTE, regions: staticFallbackRegions() };
    }
    // PERSIST best-effort: a cache-write failure logs but STILL serves the fresh live result.
    const fetchedAt = new Date(now).toISOString();
    try {
      await this.cache().updateOne({ _id: key } as never, { $set: { regions, fetchedAt } } as never, { upsert: true });
    } catch (e) {
      this.logger.warn(`region cache write failed for ${key} (serving live anyway): ${String(e)}`);
    }
    return { v: 1, source: 'azure-live', fetchedAt, note: '', regions };
  }
}
