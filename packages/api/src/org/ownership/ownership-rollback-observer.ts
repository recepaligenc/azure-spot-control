/** Standalone read-only cloud adapter for the offline rollback command. No AppModule or scheduler boot. */
import { MongoService } from '../../mongo/mongo.service';
import { AzureComputeService } from '../../azure/azure-compute.service';
import { generationOf } from '../../azure/ownership-names';
import { claimedByOrg } from '../../azure/spot-org-gate';
import { MtAzureCredentialFactory } from '../mt-reconcile/mt-azure-credential.factory';
import { MongoAccountsRepo } from '../repos/accounts.repo';
import { trustedScopeForWorkerIteration } from '../trusted-org-scope';
import { azureRefFromId, type ClaimView } from './ownership-record';
import type { RollbackObservation } from './ownership-rollback';

export class OwnershipRollbackObserver {
  constructor(private readonly mongo: MongoService, private readonly accounts: MongoAccountsRepo,
    private readonly credentials: MtAzureCredentialFactory, private readonly compute: Pick<AzureComputeService, 'getVmIdentityTags'>) {}

  async read(claim: ClaimView): Promise<RollbackObservation> {
    // Scope originates in the organization registry, before any credential lookup.
    const org = await this.mongo.registryCollection('orgs').findOne({ _id: claim.orgId } as never);
    if (!org || typeof org._id !== 'string') throw new Error('rollback: organization unavailable');
    const scope = trustedScopeForWorkerIteration(org._id);
    const ctx = { userId: 'system:ownership-rollback', orgId: scope.orgId, role: 'org-admin' as const, subtreeIds: [scope.orgId] };
    const account = claim.accountId ? await this.accounts.get(ctx, claim.accountId) : null;
    const azure = azureRefFromId(claim._id);
    if (!account || !azure || account.subscriptionId.toLowerCase() !== azure.subscriptionId.toLowerCase()
      || (account.scopeRg && account.scopeRg.toLowerCase() !== azure.resourceGroup.toLowerCase())
      || generationOf(account.spOrgNonce) === null) throw new Error('rollback: account or resource scope unavailable');
    const ref = await this.credentials.toAccountRef(scope, account);
    const vm = await this.compute.getVmIdentityTags(ref, azure.resourceGroup, azure.name);
    if (vm && vm.azureId.toLowerCase() !== claim._id) throw new Error('rollback: provider identity mismatch');
    return { orgId: scope.orgId, accountId: account._id, resourceId: claim._id,
      ...(vm?.instanceId ? { instanceId: vm.instanceId } : {}), readAt: new Date(),
      observed: vm ? claimedByOrg(vm.tags, account.spOrgNonce) ? 'ours' : 'not-ours' : 'absent' };
  }
}
