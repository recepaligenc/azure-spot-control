/**
 * The narrow `BoxAccessResolver` seam (§3.6) — the keystone that resolves a box WITHIN the caller's org to its
 * account + nonce + cloud + locator (the access-mode policy + drift hang off this), and reads/writes the per-box mode
 * policy (on the existing `vms` doc) + the org access defaults (on the existing `settings` doc).
 *
 * Isolation: a cross-org box id is simply not in this org's collection → `NotFoundException` (IDOR closed, §5). The
 * seam keeps the service unit-testable WITHOUT standing Mongo; the real `MongoBoxAccessResolver` wraps the existing
 * `MongoVmsRepo`/`MongoAccountsRepo` + the per-org settings collection through `OrgStore.for(orgId)`.
 *
 * Cloud derivation: the multi-tenant `AccountDoc` is Azure-shaped today (subscriptionId/azureTenantId), and Azure is
 * the only MT-realized cloud — so the resolver reports `cloud: 'azure'` for the wired path. The provider-seam types
 * carry the cloud, so when AWS/GCP MT accounts land, this is the one place to extend (a `provider` field on the
 * account); the PURE model already branches per cloud.
 */
import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { MongoVmsRepo } from '../repos/vms.repo';
import { MongoAccountsRepo } from '../repos/accounts.repo';
import { OrgStore } from '../org-store';
import type { OrgContext } from '../org.service';
import type { AccountRefV1, VmLocatorV1, CloudProvider } from '../../providers/provider-seam';
import { accountRefFromAccountDoc } from '../../providers/account-ref';
import type { AccessDefaults, AccessModePolicy } from './access-store';
import type { AccessMode, AccessModeMetaV1, ActivatorSourceV1 } from '../../../../contracts/src/m10-access-modes';

export interface ResolvedBox {
  boxAzureId: string;
  accountId: string;
  nonce: string; // the account's spOrgNonce — the isolation gate the live mutator re-enforces
  cloud: CloudProvider;
  region: string;
  powerState: string;
  account: AccountRefV1;
  locator: VmLocatorV1;
}

export interface BoxAccessResolver {
  /** Resolve a box by id within the caller's org → its account + nonce + cloud + locator. Cross-org id → NotFound. */
  resolveBox(ctx: OrgContext, boxId: string): Promise<ResolvedBox>;
  /** Read the per-box access-mode policy (defaulting to the org default when unset). */
  readAccessMode(ctx: OrgContext, boxId: string): Promise<AccessModePolicy>;
  /** Write the per-box access-mode policy onto the vms doc (targeted $set; never a power-intent tag). */
  writeAccessMode(ctx: OrgContext, boxId: string, policy: AccessModePolicy): Promise<void>;
  /** Read the org access defaults (default mode + activator source + admin CIDR). */
  readDefaults(ctx: OrgContext): Promise<AccessDefaults>;
  /** Write the org access defaults onto the settings doc. */
  writeDefaults(ctx: OrgContext, defaults: AccessDefaults): Promise<void>;
}

export const BOX_ACCESS_RESOLVER = Symbol('BOX_ACCESS_RESOLVER');

const DEFAULT_APP_PORTS = [443];

/** The real Mongo-backed resolver over the existing repos + the per-org settings collection (the SAME choke point). */
@Injectable()
export class MongoBoxAccessResolver implements BoxAccessResolver {
  constructor(
    private readonly vms: MongoVmsRepo,
    private readonly accounts: MongoAccountsRepo,
    @Inject(OrgStore) private readonly orgStore: OrgStore,
  ) {}

  async resolveBox(ctx: OrgContext, boxId: string): Promise<ResolvedBox> {
    const vm = await this.vms.get(ctx, boxId);
    if (!vm) throw new NotFoundException('vm not found'); // a cross-org id is not in this org's collection (IDOR closed)
    const acct = await this.accounts.get(ctx, vm.accountId);
    if (!acct) throw new NotFoundException("the VM's account no longer exists in this org");
    // BLOCKER #0 (seam-rewire-DESIGN §1.1.1): route through the ONE sanctioned producer so the secretless ref carries
    // the non-secret record locators (orgScopeId=ctx.orgId, accountRecordId=acct._id) — never a hand-built ref that
    // could omit them or point at a foreign org. `acct` was already fetched org-scoped (`accounts.get(ctx, ...)`).
    const account: AccountRefV1 = accountRefFromAccountDoc(ctx, acct);
    return {
      boxAzureId: vm.azureId,
      accountId: vm.accountId,
      nonce: acct.spOrgNonce,
      cloud: 'azure',
      region: vm.region,
      powerState: vm.powerState,
      account,
      locator: { resourceId: vm.azureId, name: vm.name, groupOrName: vm.resourceGroup },
    };
  }

  async readAccessMode(ctx: OrgContext, boxId: string): Promise<AccessModePolicy> {
    const vm = await this.vms.getByAzureId(ctx, boxId);
    const stored = (vm as { accessMode?: AccessMode; accessModeMeta?: AccessModeMetaV1 } | null) ?? null;
    if (stored?.accessMode && stored.accessModeMeta) {
      return { accessMode: stored.accessMode, accessModeMeta: stored.accessModeMeta };
    }
    // unset → fall back to the org default mode (design §7.1 "no mode set → defaults to org default")
    const defaults = await this.readDefaults(ctx);
    return {
      accessMode: defaults.defaultAccessMode,
      accessModeMeta: { setBy: 'default', setAt: new Date(0).toISOString(), appPorts: DEFAULT_APP_PORTS, mgmtAccess: defaults.defaultAccessMode === 'public' ? 'ssh-key' : 'bastion' },
    };
  }

  async writeAccessMode(ctx: OrgContext, boxId: string, policy: AccessModePolicy): Promise<void> {
    await this.orgStore.ensureProvisioned(ctx.orgId);
    // targeted $set on the existing vms doc (by azureId) — reachability POLICY, never a power-intent tag (DOMAIN §2)
    await this.orgStore.for(ctx.orgId).collection('vms').updateOne(
      { azureId: boxId } as never,
      { $set: { accessMode: policy.accessMode, accessModeMeta: policy.accessModeMeta } } as never,
    );
  }

  async readDefaults(ctx: OrgContext): Promise<AccessDefaults> {
    const doc = (await this.orgStore.for(ctx.orgId).collection('settings').findOne({ _id: 'org' } as never)) as
      | { defaultAccessMode?: AccessMode; activatorSource?: ActivatorSourceV1 | null; accessAdminCidr?: string | null }
      | null;
    return {
      defaultAccessMode: doc?.defaultAccessMode ?? 'public',
      activatorSource: doc?.activatorSource ?? null,
      adminCidr: doc?.accessAdminCidr ?? null,
    };
  }

  async writeDefaults(ctx: OrgContext, defaults: AccessDefaults): Promise<void> {
    await this.orgStore.ensureProvisioned(ctx.orgId);
    await this.orgStore.for(ctx.orgId).collection('settings').updateOne(
      { _id: 'org' } as never,
      { $set: { _id: 'org', orgId: ctx.orgId, defaultAccessMode: defaults.defaultAccessMode, activatorSource: defaults.activatorSource, accessAdminCidr: defaults.adminCidr } } as never,
      { upsert: true },
    );
  }
}
