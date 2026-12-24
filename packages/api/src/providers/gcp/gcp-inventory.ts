/**
 * The GCP Inventory adapter (BLOCKER #2, seam-rewire-DESIGN §2.2 — the MOCKED parity body) — implements the shared
 * `InventoryV1` seam over Compute Engine `instances.aggregatedList` (filtered to OUR `managed_by` label), with the
 * SDK MOCKED behind a narrow injected edge (zero live GCP — GATE-D). Each managed instance maps to a
 * `ManagedBoxRefV1` carrying the canonical full-resource-name locator + the instance DISPLAY name + the
 * labels-as-tags snapshot the worker's list-level org gate reads (it INVERSE-maps `managed_by`/`spot_org` → the
 * canonical `managedBy`/`spotOrg` tag keys the gate keys on). Read-only — no power/intent method.
 */
import { Injectable } from '@nestjs/common';
import type { AccountRefV1, InventoryV1, ManagedBoxRefV1, TagMap } from '../provider-seam';
import { gcpLabelsToCanonicalTags, toFullResourceName, isWellFormedGcpInstanceName } from './gcp-locator';
import { managedByApp } from '../../azure/spot-org-gate';

/** One native instance row from `aggregatedList` (the subset we read). MOCKED in tests. */
export interface GcpNativeInventoryInstance {
  selfLink?: string; // the LIVE instance's own identity → the canonical resourceId (name-reuse safe, §2.0)
  name: string; // the instance DISPLAY name (the prefix-gate input + the GCP native call's name)
  zone: string;
  labels?: Record<string, string> | null;
}

/** The narrow aggregatedList edge (§3.6) — the ONLY surface the inventory calls. MOCKED in tests; the live impl wraps
 *  `@google-cloud/compute` InstancesClient.aggregatedList(project, filter='labels.managed_by=spot-gatekeeper'). */
export interface GcpInventoryClient {
  aggregatedList(args: { accessToken: string; project: string }): Promise<GcpNativeInventoryInstance[]>;
}

/** Mints the per-account access token (the IdentityModel seam) — injected so the inventory never holds a secret. */
export type GcpTokenMinter = (acct: AccountRefV1) => Promise<{ accessToken: string }>;

@Injectable()
export class GcpInventory implements InventoryV1 {
  constructor(
    private readonly client: GcpInventoryClient,
    private readonly mintToken: GcpTokenMinter,
  ) {}

  async listManagedBoxes(acct: AccountRefV1): Promise<ManagedBoxRefV1[]> {
    const { accessToken } = await this.mintToken(acct);
    const instances = await this.client.aggregatedList({ accessToken, project: acct.accountScopeId });

    const rows: ManagedBoxRefV1[] = [];
    for (const inst of instances ?? []) {
      const tags: TagMap = gcpLabelsToCanonicalTags(inst.labels);
      // defense-in-depth: re-check the managedBy gate on the inverse-mapped tags (never trust the server filter alone).
      if (!managedByApp(tags)) continue; // the shared read rule: no conflicting spelling either
      // the LIVE instance's own canonical id (its selfLink), grammar-validated — name-reuse safe (§2.0). A row with no
      // usable selfLink is dropped (the worker re-reads per-box anyway); we never emit a half-parsed/invalid id.
      const resourceId = toFullResourceName(inst.selfLink ?? '');
      if (!isWellFormedGcpInstanceName(resourceId)) continue;
      rows.push({
        loc: { resourceId, name: inst.name, groupOrName: inst.zone }, // loc.name = instance name (the GCP native call)
        name: inst.name, // on GCP the display name == the instance name; carried explicitly for cross-cloud parity
        tags,
      });
    }
    return rows;
  }
}
