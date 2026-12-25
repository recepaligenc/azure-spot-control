import { Injectable } from '@nestjs/common';
import { NetworkManagementClient } from '@azure/arm-network';
import type { DomainBoxMappedEventV1 } from '@idlezero/contracts';
import { claimedByOrg } from '../azure/spot-org-gate';
import { credentialFor } from '../azure/azure-credential';
import { AzureDeleteOps } from '../azure/azure-delete-ops.service';
import { MongoService } from '../mongo/mongo.service';
import { MongoAccountsRepo } from '../org/repos/accounts.repo';
import { MongoVmsRepo } from '../org/repos/vms.repo';
import { MtAzureCredentialFactory } from '../org/mt-reconcile/mt-azure-credential.factory';
import { trustedScopeFromContext } from '../org/trusted-org-scope';
import type { OrgContext } from '../org/org.service';
import { isUpstreamSafe, type Upstream } from './wake-decision';

export class PermanentProjectionError extends Error {
  constructor(readonly code: string) { super(code); }
}
export interface BindingMaterial { upstream: Upstream; signatureKid: string }
export abstract class DomainBindingMaterializer {
  abstract read(ctx: OrgContext, event: DomainBoxMappedEventV1): Promise<BindingMaterial>;
}

/** Cloud READS only. Key issuance and endpoint policy are existing operator prerequisites, never inferred from an event. */
@Injectable()
export class AzureDomainBindingMaterializer extends DomainBindingMaterializer {
  constructor(private readonly accounts: MongoAccountsRepo, private readonly creds: MtAzureCredentialFactory,
    private readonly azure: AzureDeleteOps, private readonly mongo: MongoService, private readonly vms: MongoVmsRepo) { super(); }
  async read(ctx: OrgContext, event: DomainBoxMappedEventV1): Promise<BindingMaterial> {
    const account = await this.accounts.get(ctx, event.accountId);
    if (!account || (account.secretExpiresAt && new Date(account.secretExpiresAt).getTime() <= Date.now())) throw new PermanentProjectionError('account-unavailable');
    const config = account.wifConfig as { vnetCidrs?: string[]; upstreamPorts?: number[]; domainUpstream?: { scheme?: string; port?: number } } | undefined;
    const scheme = config?.domainUpstream?.scheme, port = config?.domainUpstream?.port;
    if (!Array.isArray(config?.vnetCidrs) || !config.vnetCidrs.length || config.vnetCidrs.some(c => typeof c !== 'string')
        || !['http', 'https'].includes(scheme ?? '') || !Number.isInteger(port) || port! < 1 || port! > 65535
        || (config.upstreamPorts !== undefined && (!Array.isArray(config.upstreamPorts) || config.upstreamPorts.some(p => !Number.isInteger(p))))) throw new PermanentProjectionError('endpoint-policy-missing');
    const key = await this.mongo.registryCollection<{ _id: string; kid: string; orgId: string; accountId: string; enabled: boolean; secret: string; revocationEpoch: number }>('activator_keys').findOne({ orgId: ctx.orgId, accountId: event.accountId, enabled: true });
    if (!key || typeof key.kid !== 'string' || !key.kid || key._id !== key.kid || typeof key.secret !== 'string' || !key.secret
        || !Number.isSafeInteger(key.revocationEpoch) || Number(key.revocationEpoch) < 0) throw new PermanentProjectionError('signing-identity-missing');
    const ref = await this.creds.toAccountRef(trustedScopeFromContext(ctx), account);
    const scopedRg = ref.listingPolicy?.resourceGroup ?? ref.scopeRg;
    const vmParts = /^\/subscriptions\/([^/]+)\/resourceGroups\/([^/]+)\/providers\/Microsoft.Compute\/virtualMachines\/([^/]+)$/i.exec(event.boxAzureId);
    if (!vmParts || vmParts[1].toLowerCase() !== ref.subscriptionId.toLowerCase()
        || (scopedRg && vmParts[2].toLowerCase() !== scopedRg.toLowerCase())) throw new PermanentProjectionError('vm-scope-mismatch');
    const mirror = await this.vms.getByAzureIdAnyCase(ctx, event.boxAzureId);
    if (!mirror || mirror.accountId !== event.accountId || !mirror.vmId) throw new PermanentProjectionError('vm-identity-unconfirmed');
    const vm = await boundedRead(this.azure.readVm(ref, event.boxAzureId));
    if (!vm || vm.id.toLowerCase() !== event.boxAzureId.toLowerCase() || !claimedByOrg(vm.tags, account.spOrgNonce) || vm.vmId !== mirror.vmId) throw new PermanentProjectionError('vm-identity-mismatch');
    const network = new NetworkManagementClient(credentialFor(ref), ref.subscriptionId, { retryOptions: { maxRetries: 0 } });
    for (const nic of vm.nics) {
      const parts = /^\/subscriptions\/([^/]+)\/resourceGroups\/([^/]+)\/providers\/Microsoft.Network\/networkInterfaces\/([^/]+)$/i.exec(nic.id);
      if (!parts || parts[1].toLowerCase() !== ref.subscriptionId.toLowerCase()
          || (scopedRg && parts[2].toLowerCase() !== scopedRg.toLowerCase())) continue;
      const observed = await boundedRead(network.networkInterfaces.get(parts[2], parts[3], { abortSignal: AbortSignal.timeout(15000) }));
      if (observed.virtualMachine?.id?.toLowerCase() !== vm.id.toLowerCase()) continue;
      for (const ip of observed.ipConfigurations ?? []) {
        if (!ip.privateIPAddress) continue;
        const upstream = { scheme: scheme as 'http' | 'https', port: port!, addr: ip.privateIPAddress };
        if (isUpstreamSafe(upstream, { accountCidrs: config.vnetCidrs, allowedPorts: config.upstreamPorts?.length ? config.upstreamPorts : [80, 443, 8080, 8443], allowedSchemes: ['http', 'https'] }).ok) {
          return { upstream, signatureKid: key.kid };
        }
      }
    }
    throw new PermanentProjectionError('cloud-upstream-unconfirmed');
  }
}

async function boundedRead<T>(read: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  try {
    return await Promise.race([read, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Cloud read deadline')), 20000); })]);
  } catch (error) {
    const status = (error as { statusCode?: number; status?: number }).statusCode ?? (error as { status?: number }).status;
    if (status === 401 || status === 403) throw new PermanentProjectionError('cloud-read-denied');
    throw error;
  } finally { clearTimeout(timer!); }
}
