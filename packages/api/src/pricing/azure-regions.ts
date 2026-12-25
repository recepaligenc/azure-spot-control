import { Injectable } from '@nestjs/common';
import { armFetch } from '../azure/arm-fetch';
import type { RegionV1 } from '@idlezero/contracts';
// VALUE imports via the relative contract file (repo convention — runtime bare-specifier value require would fail).
import { CREATE_BOX_REGIONS, regionLabel } from '../../../contracts/src/m12-create-box';
import { AzureComputeService } from '../azure/azure-compute.service';
import { MtAzureCredentialFactory } from '../org/mt-reconcile/mt-azure-credential.factory';
import type { AccountDoc } from '../org/repos/accounts.repo';
import type { TrustedOrgScope } from '../org/trusted-org-scope';

/**
 * M17 — the LIVE Azure region inventory: the subscription's deployable locations from the management `locations` REST
 * endpoint (no dedicated SDK — same account-token + REST approach as AzurePlacementService). READ-ONLY: listing
 * locations moves no money and mutates nothing. Behind a port so it's mockable + the one live-call site is isolated;
 * the catalog service falls back to the static CREATE_BOX_REGIONS when this throws (no creds here).
 */
export const AZURE_REGIONS = Symbol('AZURE_REGIONS');
export interface AzureRegionsPort {
  listRegions(input: { scope: TrustedOrgScope; account: AccountDoc }): Promise<RegionV1[]>;
}

type LocationRec = { name?: string; displayName?: string; metadata?: { regionType?: string; regionCategory?: string; geographyGroup?: unknown } };

// The 2022-12-01 locations contract supplies this metadata; never infer it from a region code or display name.
function geographyGroup(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text.length > 0 && text.length <= 80 && ![...text].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127) ? text : null;
}

/**
 * PURE map: Azure `locations` REST records → deployable RegionV1[]. Keep only PHYSICAL, RECOMMENDED regions (drops
 * logical/edge/non-recommended entries that aren't normal VM-create targets), sorted by display name.
 */
export function mapLocations(items: LocationRec[]): RegionV1[] {
  return items
    .filter((l) => !!l.name && !!l.displayName && l.metadata?.regionType === 'Physical' && l.metadata?.regionCategory === 'Recommended')
    .map((l) => ({ name: l.name!, displayName: l.displayName!, geographyGroup: geographyGroup(l.metadata?.geographyGroup) }))
    .sort((a, b) => a.displayName.localeCompare(b.displayName));
}

/** The built-in static subset (CREATE_BOX_REGIONS + friendly labels) — the honest fallback when Azure is unreachable. */
export function staticFallbackRegions(): RegionV1[] {
  return CREATE_BOX_REGIONS.map((r) => ({ name: r, displayName: regionLabel(r), geographyGroup: null }));
}

@Injectable()
export class AzureRegions implements AzureRegionsPort {
  constructor(
    private readonly compute: AzureComputeService,
    private readonly creds: MtAzureCredentialFactory,
  ) {}

  async listRegions({ scope, account }: { scope: TrustedOrgScope; account: AccountDoc }): Promise<RegionV1[]> {
    const ref = await this.creds.toAccountRef(scope, account);
    const token = await this.compute.getManagementToken(ref, AbortSignal.timeout(10_000));
    const res = await armFetch(
      `https://management.azure.com/subscriptions/${account.subscriptionId}/locations?api-version=2022-12-01`,
      token,
      { signal: AbortSignal.timeout(10_000) },
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = (await res.json()) as { value?: LocationRec[] };
    if (!Array.isArray(body.value)) throw new Error('malformed locations response (value is not an array)'); // codex M17 #1
    return mapLocations(body.value);
  }
}
