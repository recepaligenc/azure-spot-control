import { Injectable } from '@nestjs/common';
import { ComputeManagementClient } from '@azure/arm-compute';
import type { LiveVmSizeV1 } from '@idlezero/contracts';
// VALUE imports via the relative contract files (repo convention — runtime bare-specifier value require would fail).
import { vmSizeCategory } from '../../../contracts/src/m16-vm-sizes';
import { SIZE_CATALOG } from '../../../contracts/src/m15-size-pricing';
import { normalizeRegion } from './retail-prices.service';
import { MtAzureCredentialFactory } from '../org/mt-reconcile/mt-azure-credential.factory';
import type { AccountDoc } from '../org/repos/accounts.repo';
import type { TrustedOrgScope } from '../org/trusted-org-scope';

/**
 * The LIVE VM-size inventory (M16) — reads the region's real size list from Azure `Microsoft.Compute/skus` via the
 * account's credential, mapped to the display capabilities. Isolated behind a port so it is mockable in tests and the
 * live SDK call stays in one place (this environment has no `az` → the catalog service falls back to the static
 * subset when this throws). READ-ONLY: listing SKUs moves no money and mutates nothing.
 */
export const VM_SKU_INVENTORY = Symbol('VM_SKU_INVENTORY');
export interface VmSkuInventoryPort {
  listVmSizes(input: { scope: TrustedOrgScope; account: AccountDoc; region: string }): Promise<LiveVmSizeV1[]>;
}

// The Azure capability names we read (see design/M16). Values are strings on the SKU record.
type Cap = { name?: string; value?: string };
// Azure expresses a Location restriction EITHER via `values` OR `restrictionInfo.locations` (codex M16) — both matter.
type SkuRestriction = { type?: string; values?: string[]; reasonCode?: string; restrictionInfo?: { locations?: string[] } };
type ResourceSkuLike = { resourceType?: string; name?: string; locations?: string[]; capabilities?: Cap[]; restrictions?: SkuRestriction[] };

const capValue = (sku: ResourceSkuLike, name: string): string | undefined =>
  sku.capabilities?.find((c) => c.name === name)?.value;
const toNum = (v: string | undefined): number | null => {
  if (v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/**
 * PURE mapping: one Azure Resource SKU → LiveVmSizeV1, or null when it is not a VM size available in this region.
 * Capabilities Azure omits become null (shown as — , never guessed). `restricted` = Azure returned a Location
 * restriction covering this region (NotAvailableForSubscription / quota) — the size is shown but not creatable.
 */
export function mapResourceSku(sku: ResourceSkuLike, region: string): LiveVmSizeV1 | null {
  if (sku.resourceType !== 'virtualMachines' || !sku.name) return null;
  const wantRegion = normalizeRegion(region);
  const locations = (sku.locations ?? []).map((l) => normalizeRegion(l));
  if (locations.length > 0 && !locations.includes(wantRegion)) return null; // not offered in this region
  const restricted = (sku.restrictions ?? []).some(
    (r) => r.type === 'Location' && [...(r.values ?? []), ...(r.restrictionInfo?.locations ?? [])].map((v) => normalizeRegion(v)).includes(wantRegion),
  );
  return {
    name: sku.name,
    category: vmSizeCategory(sku.name),
    vCpus: toNum(capValue(sku, 'vCPUs')),
    ramGiB: toNum(capValue(sku, 'MemoryGB')),
    gpus: toNum(capValue(sku, 'GPUs')), // null when Azure omits it (a new GPU family) — never guessed as 0 (codex M16)
    maxDataDisks: toNum(capValue(sku, 'MaxDataDiskCount')),
    spotCapable: (capValue(sku, 'LowPriorityCapable') ?? '').toLowerCase() === 'true',
    restricted,
  };
}

/** The built-in static subset (from SIZE_CATALOG) used as the honest fallback when Azure can't be reached. GPU /
 *  max-data-disks are unknown for the static rows (null / 0) — the source label tells the user it is a fallback. */
export function staticFallbackSizes(): LiveVmSizeV1[] {
  return SIZE_CATALOG.map((e) => ({
    name: e.size,
    category: vmSizeCategory(e.size),
    vCpus: e.vCpus,
    ramGiB: e.ramGiB,
    gpus: 0,
    maxDataDisks: null,
    spotCapable: e.spotCapable,
    restricted: false,
  }));
}

@Injectable()
export class AzureVmSkuInventory implements VmSkuInventoryPort {
  constructor(private readonly creds: MtAzureCredentialFactory) {}

  async listVmSizes({ scope, account, region }: { scope: TrustedOrgScope; account: AccountDoc; region: string }): Promise<LiveVmSizeV1[]> {
    const credential = await this.creds.credentialFor(scope, account);
    const client = new ComputeManagementClient(credential, account.subscriptionId);
    const out: LiveVmSizeV1[] = [];
    // server-side $filter narrows to the region; the pure mapper re-checks + drops non-VM / restricted-elsewhere rows.
    const iterator = client.resourceSkus.list({ filter: `location eq '${normalizeRegion(region)}'` });
    for await (const sku of iterator) {
      const mapped = mapResourceSku(sku as ResourceSkuLike, region);
      if (mapped) out.push(mapped);
    }
    return out;
  }
}
