import { Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { LiveVmSizeV1, VmSizeCatalogV1 } from '@idlezero/contracts';
// VALUE import via the relative contract file (repo convention — runtime bare-specifier value require would fail).
import { VM_SIZE_CACHE_TTL_MS } from '../../../contracts/src/m16-vm-sizes';
import { MongoService } from '../mongo/mongo.service';
import { MongoAccountsRepo } from '../org/repos/accounts.repo';
import type { OrgContext } from '../org/org.service';
import { normalizeRegion } from './retail-prices.service';
import { VM_SKU_INVENTORY, staticFallbackSizes, type VmSkuInventoryPort } from './vm-sku-inventory';
import { trustedScopeFromContext } from '../org/trusted-org-scope';

interface CacheDoc { _id: string; subscriptionId: string; region: string; sizes: LiveVmSizeV1[]; fetchedAt: string }
const REGISTRY = 'vm_sku_catalog';
const STATIC_NOTE = 'Live Azure sizes are unavailable here (no cloud credential / unreachable) — showing a built-in subset. Connect an account with a valid credential to get the region’s full live catalog.';
const STALE_NOTE = 'Live Azure is temporarily unreachable — showing the last cached list.';

/**
 * M16 VM-size catalog — serves the region's size list from a 1-DAY CACHE (owner rule), refreshing from Azure Resource
 * SKUs when the cache is stale. Cache key is (subscriptionId, region): the SKU set — including the per-subscription
 * `restricted` flag — is objective for a subscription+region, so two orgs on the same subscription share it (no
 * tenant secret is cached; the size list is public Azure inventory). Honest fallbacks: stale cache, then a built-in
 * static subset, each labelled via `source`/`note` so the UI never presents a fallback as the live truth.
 */
@Injectable()
export class VmSizeCatalogService {
  private readonly logger = new Logger(VmSizeCatalogService.name);
  constructor(
    private readonly mongo: MongoService,
    private readonly accounts: MongoAccountsRepo,
    @Inject(VM_SKU_INVENTORY) private readonly inventory: VmSkuInventoryPort,
  ) {}

  /** Overridable clock (spied in unit tests; not a global Date mock — §4.6). */
  protected nowMs(): number { return Date.now(); }

  private cache() { return this.mongo.registryCollection<CacheDoc>(REGISTRY); }

  async catalog(ctx: OrgContext, accountId: string, region: string): Promise<VmSizeCatalogV1> {
    const acct = await this.accounts.get(ctx, accountId); // org-scoped: a cross-org id is simply absent → 404
    if (!acct) throw new NotFoundException('account not found');
    const regionNorm = normalizeRegion(region);
    const key = `${acct.subscriptionId}:${regionNorm}`;
    const now = this.nowMs();

    const cached = (await this.cache().findOne({ _id: key })) as CacheDoc | null;
    // A cache entry is only USABLE when it holds a non-empty size array — an empty/corrupt doc must never be served
    // as authoritative nor as the stale fallback (codex M17 r2 MAJOR).
    const cachedUsable = !!cached && Array.isArray(cached.sizes) && cached.sizes.length > 0;
    if (cachedUsable && now - new Date(cached!.fetchedAt).getTime() < VM_SIZE_CACHE_TTL_MS) {
      return { v: 1, region, source: 'cache', fetchedAt: cached!.fetchedAt, note: '', sizes: cached!.sizes };
    }

    // FETCH + VALIDATE (only a fetch/validation failure enters the stale/static cascade — a successful-but-unwritable
    // cache must NOT discard live data, codex M17 #2). An EMPTY live list is treated as unavailable (a malformed
    // response / all-filtered map must never be cached as authoritative "azure-live" — else every create is rejected, #1).
    let sizes: LiveVmSizeV1[];
    try {
      sizes = await this.inventory.listVmSizes({ scope: trustedScopeFromContext(ctx), account: acct, region });
      if (sizes.length === 0) throw new Error('empty size list');
    } catch (e) {
      this.logger.warn(`VM SKU list failed for ${key}: ${String(e)}`);
      if (cachedUsable) return { v: 1, region, source: 'cache', fetchedAt: cached!.fetchedAt, note: STALE_NOTE, sizes: cached!.sizes };
      return { v: 1, region, source: 'static-fallback', fetchedAt: new Date(now).toISOString(), note: STATIC_NOTE, sizes: staticFallbackSizes() };
    }
    // PERSIST best-effort: a cache-write failure logs but STILL serves the fresh live result.
    const fetchedAt = new Date(now).toISOString();
    try {
      await this.cache().updateOne(
        { _id: key } as never,
        { $set: { subscriptionId: acct.subscriptionId, region: regionNorm, sizes, fetchedAt } } as never,
        { upsert: true },
      );
    } catch (e) {
      this.logger.warn(`VM SKU cache write failed for ${key} (serving live anyway): ${String(e)}`);
    }
    return { v: 1, region, source: 'azure-live', fetchedAt, note: '', sizes };
  }
}
