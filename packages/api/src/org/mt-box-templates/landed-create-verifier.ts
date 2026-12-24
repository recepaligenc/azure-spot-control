import { ConflictException, Injectable } from '@nestjs/common';
import { AzureDeleteOps, type ResourceInventory } from '../../azure/azure-delete-ops.service';
import { claimedByOrg, unambiguousTagValue } from '../../azure/spot-org-gate';
import { TAG } from '../../azure/vm-tags';
import { MongoAccountsRepo } from '../repos/accounts.repo';
import { MtAzureCredentialFactory } from '../mt-reconcile/mt-azure-credential.factory';
import { trustedScopeFromContext } from '../trusted-org-scope';
import type { OrgContext } from '../org.service';
import type { CreateProgress, VerifiedResource } from './box-template.types';
import { requiredKeys } from './create-attempt';
import { CreateEvidenceFactory } from './create-evidence';

export abstract class LandedCreateVerifier {
  abstract verify(ctx: OrgContext, row: Record<string, unknown>): Promise<VerifiedResource[]>;
}
const refused = () => new ConflictException('Fresh Azure identity and attachment evidence is incomplete; the attempt remains open');

/** Fresh reads only; original creation identity and the exact requested resource graph must still agree. */
@Injectable()
export class AzureLandedCreateVerifier extends LandedCreateVerifier {
  constructor(private readonly accounts: MongoAccountsRepo, private readonly creds: MtAzureCredentialFactory,
    private readonly azure: AzureDeleteOps, private readonly evidence: CreateEvidenceFactory) { super(); }
  async verify(ctx: OrgContext, row: Record<string, unknown>): Promise<VerifiedResource[]> {
    try {
      const progress = row.createProgress as CreateProgress | undefined;
      if (!progress?.requested || !progress.intended?.length || typeof row.createdVmId !== 'string' || !row.createdVmId) throw refused();
      if (progress.binding && (progress.binding.orgId !== ctx.orgId || progress.binding.accountId !== row.accountId
          || progress.binding.requestId !== row.createRequestId || progress.binding.payloadHash !== row.payloadHash)) throw refused();
      const account = await this.accounts.get(ctx, String(row.accountId)); if (!account) throw refused();
      const ref = await this.creds.toAccountRef(trustedScopeFromContext(ctx), account);
      const scopedRg = ref.listingPolicy?.resourceGroup ?? ref.scopeRg;
      const scoped = (id: unknown) => {
        if (typeof id !== 'string') throw refused();
        const m = /^\/subscriptions\/([^/]+)\/resourceGroups\/([^/]+)\/providers\/Microsoft\.(?:Compute|Network)\/[^/]+\/[^/]+$/i.exec(id);
        if (!m || m[1].toLowerCase() !== ref.subscriptionId.toLowerCase() || (scopedRg && m[2].toLowerCase() !== scopedRg.toLowerCase())) throw refused();
        return id;
      };
      const target = scoped(row.azureId), original = String(row.createId ?? progress.binding?.attemptId ?? row._id);
      const operationEvidence = this.evidence.forAccount(ctx, String(row.accountId));
      for (const op of progress.operations ?? []) {
        const resource = progress.intended.find(i => i.key === op.key);
        if (await operationEvidence.readOperation(op.url, op, resource, progress) !== 'Succeeded') throw refused();
      }
      const vm = await this.azure.readVm(ref, target);
      if (!vm || vm.id.toLowerCase() !== target.toLowerCase() || vm.vmId !== row.createdVmId || vm.provisioningState !== 'Succeeded'
          || !claimedByOrg(vm.tags, account.spOrgNonce) || unambiguousTagValue(vm.tags, TAG.spotCreateId) !== original) throw refused();
      const keys = [...new Set([...requiredKeys(progress.requested), ...progress.intended.map(i => i.key)])];
      const result: VerifiedResource[] = [], at = new Date().toISOString();
      for (const key of keys) {
        const intended = progress.intended.filter(i => i.key === key);
        if (intended.length !== 1) throw refused();
        const id = scoped(intended[0].id), lower = id.toLowerCase();
        if (key === 'vm') { if (lower !== target.toLowerCase()) throw refused(); result.push({ key, instanceId: vm.vmId, at }); continue; }
        if (key === 'nic') {
          if (!vm.nics.some(n => n.id.toLowerCase() === lower)) throw refused();
          const nic = await this.azure.readNic(ref, id);
          if (!nic || nic.provisioningState !== 'Succeeded' || !claimedByOrg(nic.tags, account.spOrgNonce)
              || unambiguousTagValue(nic.tags, TAG.spotCreateId) !== original) throw refused();
          const nsg = progress.intended.find(i => i.key === 'nsg'), pip = progress.intended.find(i => i.key === 'public-ip');
          if ((nsg?.id && nic.nsgId?.toLowerCase() !== nsg.id.toLowerCase())
              || (pip?.id && !nic.ipConfigs.some(ip => ip.publicIpId?.toLowerCase() === pip.id!.toLowerCase()))) throw refused();
          result.push({ key, instanceId: nic.instanceId, at }); continue;
        }
        const disk = key === 'os-disk' || key === 'data-disk';
        const resource = await this.azure.readResource(ref, disk ? 'disk' : key, id) as ResourceInventory | null;
        if (!resource || resource.id.toLowerCase() !== lower || resource.provisioningState !== 'Succeeded') throw refused();
        if (disk) {
          const attached = key === 'os-disk' ? vm.osDisk?.id.toLowerCase() === lower : vm.dataDisks.some(d => d.id.toLowerCase() === lower);
          if (!attached || resource.attachedTo?.toLowerCase() !== target.toLowerCase() || !resource.instanceId) throw refused();
          if (key === 'os-disk' && (typeof row.createdOsDiskId !== 'string' || resource.instanceId !== row.createdOsDiskId)) throw refused();
          if (key === 'data-disk' && progress.requested.dataDisk.kind === 'kept'
              && (lower !== progress.requested.dataDisk.diskId.toLowerCase() || resource.instanceId !== progress.requested.dataDisk.instanceId)) throw refused();
        }
        if (key !== 'os-disk' && !(key === 'data-disk' && progress.requested.dataDisk.kind === 'kept')
            && (!claimedByOrg(resource.tags, account.spOrgNonce) || unambiguousTagValue(resource.tags, TAG.spotCreateId) !== original)) throw refused();
        result.push({ key, instanceId: resource.instanceId, at });
      }
      return result;
    } catch { throw refused(); }
  }
}
