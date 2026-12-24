import { ConflictException, Injectable } from '@nestjs/common';
import { AzureDeleteOps } from '../../azure/azure-delete-ops.service';
import { isAppDataDisk } from '../../azure/creation-provenance';
import { MtAzureCredentialFactory } from '../mt-reconcile/mt-azure-credential.factory';
import { MongoAccountsRepo } from '../repos/accounts.repo';
import type { VmDoc } from '../repos/vms.repo';
import type { OrgContext } from '../org.service';
import { trustedScopeFromContext } from '../trusted-org-scope';
import { sourceKindOf, type StorageRead } from './build-settings';
import { ID_SHAPE } from './disk-id';
import type { PlacementVerdict } from '../mt-vms/kept-disk-placement';
import { placementFits } from '../mt-vms/kept-disk-placement';
import { isKept } from '../mt-vms/kept-disks.service';

/**
 * What the server reads from Azure to build a template (design §3.2): "the disks are read from Azure by the same reads the
 * delete executor uses". A port, so the service is tested without Azure and the live reads stay behind the credential seam.
 * A read that fails REJECTS (the global filter maps an `AzureOperationError` to 502) — nothing is saved on a failed read.
 */
export abstract class BoxStorageReader {
  abstract read(ctx: OrgContext, box: Pick<VmDoc, 'azureId' | 'accountId' | 'resourceGroup'>): Promise<StorageRead>;
}

@Injectable()
export class AzureBoxStorageReader extends BoxStorageReader {
  constructor(
    private readonly accounts: MongoAccountsRepo,
    private readonly creds: MtAzureCredentialFactory,
    private readonly azure: AzureDeleteOps,
  ) { super(); }

  async read(ctx: OrgContext, box: Pick<VmDoc, 'azureId' | 'accountId' | 'resourceGroup'>): Promise<StorageRead> {
    if (sourceKindOf(box.azureId) === 'mock') return { kind: 'mock' };
    const acct = await this.accounts.get(ctx, box.accountId);
    if (!acct) throw new ConflictException('the account this box belongs to is not in this organization any more');
    const account = await this.creds.toAccountRef(trustedScopeFromContext(ctx), acct);
    const vm = await this.azure.readVm(account, box.azureId);
    if (!vm) throw new ConflictException('the VM is no longer in Azure — refresh the box list');
    const scope = { subscriptionId: acct.subscriptionId, rg: acct.scopeRg ?? box.resourceGroup };
    const os = vm.osDisk ? await this.azure.readResource(account, 'disk', vm.osDisk.id) : null;
    let publicIp = false;
    for (const ref of vm.nics) {
      const nic = await this.azure.readNic(account, ref.id);
      if (nic?.ipConfigs.some((c) => c.publicIpId)) publicIp = true;
    }
    const dataDisks = [];
    for (const ref of vm.dataDisks) {
      const d = await this.azure.readResource(account, 'disk', ref.id);
      if (!d) continue;
      dataDisks.push({
        id: d.id, instanceId: d.instanceId, sizeGb: d.sizeGiB, sku: d.sku,
        // the same rule the delete dialog shows the person and the executor applies
        createdByApp: isAppDataDisk(d.tags, d.id, acct.spOrgNonce, scope),
      });
    }
    return { kind: 'real', vmId: vm.vmId, osDiskGb: os?.sizeGiB ?? null, publicIp, dataDisks };
  }
}

/** What the Start-again read learns about a template's kept disk (Q3's eligibility). */
export type KeptDiskFacts =
  | { state: 'gone' }
  | { state: 'unreadable'; reason: string }
  | {
    state: 'present'; id: string; name: string; instanceId: string | null; isKept: boolean; attachedTo: string | null;
    deleting: boolean; sizeGiB: number | null; sku: string | null; location: string | null; fit: PlacementVerdict;
  };

export abstract class KeptDiskReader {
  abstract read(ctx: OrgContext, accountId: string, diskId: string, region: string): Promise<KeptDiskFacts>;
}

@Injectable()
export class AzureKeptDiskReader extends KeptDiskReader {
  constructor(
    private readonly accounts: MongoAccountsRepo,
    private readonly creds: MtAzureCredentialFactory,
    private readonly azure: AzureDeleteOps,
  ) { super(); }

  async read(ctx: OrgContext, accountId: string, diskId: string, region: string): Promise<KeptDiskFacts> {
    const acct = await this.accounts.get(ctx, accountId);
    if (!acct) return { state: 'unreadable', reason: 'the account the template was saved for is not in this organization any more' };
    const where = ID_SHAPE.exec(diskId);
    if (!where || !acct.scopeRg || where[1].toLowerCase() !== acct.subscriptionId.toLowerCase() || where[2].toLowerCase() !== acct.scopeRg.toLowerCase()) {
      return { state: 'unreadable', reason: 'the saved disk is not in this account\'s resource group' };
    }
    const account = await this.creds.toAccountRef(trustedScopeFromContext(ctx), acct);
    const d = await this.azure.readResource(account, 'disk', diskId);
    if (!d) return { state: 'gone' };
    return {
      state: 'present', id: d.id, name: d.name, instanceId: d.instanceId, isKept: isKept(d, acct.spOrgNonce), attachedTo: d.attachedTo,
      deleting: (d.provisioningState ?? '').toLowerCase() === 'deleting', sizeGiB: d.sizeGiB, sku: d.sku, location: d.location,
      fit: placementFits(d, { location: region, zones: [] }), // a new box is created regional
    };
  }
}
