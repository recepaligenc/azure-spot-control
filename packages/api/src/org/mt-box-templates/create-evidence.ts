import { readCreateOperation } from '../../azure/azure-create-operation';
import { Injectable } from '@nestjs/common';
import type { AccountRef } from '../../azure/azure-credential';
import { AzureDeleteOps } from '../../azure/azure-delete-ops.service';
import { MtAzureCredentialFactory } from '../mt-reconcile/mt-azure-credential.factory';
import { MongoAccountsRepo } from '../repos/accounts.repo';
import type { OrgContext } from '../org.service';
import { trustedScopeFromContext } from '../trusted-org-scope';
import type { CreateProgress, IntendedResource, OperationRecord } from './box-template.types';
import type { AzureEvidence, OperationReading, ResourceReading } from './create-attempt';
import type { DiskReading, HoldProbe, VmReading } from './kept-disk-reservation.service';

/** Read only the attempt's scoped ARM operation receipt or a legacy firsthand awaited-delete receipt.
 * Unknown/expired/invalid operation evidence stays unreadable; resource absence alone never settles a write. */
export const AWAITED_PREFIX = 'awaited:';

/** The url a writer records for a delete its own awaited call completed (`CreateProgressPort.deleted`). */
export const awaitedDeleteUrl = (key: string, name: string): string => `${AWAITED_PREFIX}delete:${key}:${name}`;

const readOperation = async (url: string): Promise<OperationReading> => (/^awaited:delete:(vm|nic|nsg|public-ip|os-disk|data-disk):[a-z0-9_.()-]+$/i.test(url) ? 'Succeeded' : 'unreadable');

@Injectable()
export class CreateEvidenceFactory {
  constructor(
    private readonly accounts: MongoAccountsRepo,
    private readonly creds: MtAzureCredentialFactory,
    private readonly azure: AzureDeleteOps,
  ) {}

  /** The account's credential, resolved on first use and only then: an attempt with nothing intended never needs it. */
  private lazyAccount(ctx: OrgContext, accountId: string): () => Promise<AccountRef> {
    let ref: Promise<AccountRef> | null = null;
    return () => {
      ref ??= (async () => {
        const acct = await this.accounts.get(ctx, accountId);
        if (!acct) throw new Error('the account is not in this organization any more');
        return this.creds.toAccountRef(trustedScopeFromContext(ctx), acct);
      })();
      return ref;
    };
  }

  /** `AzureEvidence` for one account. A read that cannot be made (credential gone, Azure unreachable) answers `unreadable`. */
  forAccount(ctx: OrgContext, accountId: string): AzureEvidence {
    const account = this.lazyAccount(ctx, accountId);
    return {
      readOperation: async (url: string, op?: OperationRecord, resource?: IntendedResource, progress?: Pick<CreateProgress, 'binding' | 'intended'>): Promise<OperationReading> => {
        if (!op?.receipt) {
          if (op && (!resource || op.purpose !== 'delete' || op.key !== resource.key || url !== awaitedDeleteUrl(resource.key, resource.name))) return 'unreadable';
          return readOperation(url);
        }
        if (url !== `arm-operation:${op.operationId}` || op.binding?.orgId !== ctx.orgId || op.binding.accountId !== accountId
            || !resource?.id || resource.id !== op.resourceId || resource.key !== op.key) return 'unreadable';
        const binding = progress?.binding;
        if (!binding || Object.keys(binding).some((k) => binding[k as keyof typeof binding] !== op.binding?.[k as keyof typeof binding])) return 'unreadable';
        const target = progress.intended.find((i) => i.id?.toLowerCase() === op.receipt!.targetId.toLowerCase());
        if (!target) return 'unreadable';
        try { return await readCreateOperation(await account(), op.receipt); } catch { return 'unreadable'; }
      },
      readResource: async (r: IntendedResource): Promise<ResourceReading> => {
        if (!r.id) return 'unreadable'; // a resource with no deterministic id (a generated data-disk name) cannot be read by identity
        try {
          const acct = await account();
          if (r.key === 'vm') return (await this.azure.readVm(acct, r.id)) ? 'present' : 'absent';
          if (r.key === 'nic') return (await this.azure.readNic(acct, r.id)) ? 'present' : 'absent';
          const kind = r.key === 'os-disk' || r.key === 'data-disk' ? 'disk' : r.key;
          return (await this.azure.readResource(acct, kind, r.id)) ? 'present' : 'absent';
        } catch {
          return 'unreadable';
        }
      },
    };
  }

  /** The sweeper's reads of a hold's target VM and disk, identity-bound (the held instance, not whatever sits at the address). */
  probeFor(ctx: OrgContext): HoldProbe {
    const accountOf = new Map<string, () => Promise<AccountRef>>();
    const account = (accountId: string) => {
      let f = accountOf.get(accountId);
      if (!f) { f = this.lazyAccount(ctx, accountId); accountOf.set(accountId, f); }
      return f();
    };
    return {
      readOperation,
      readVm: async (hold): Promise<VmReading> => {
        if (!hold.targetVm) return { state: 'unreadable' };
        try {
          const vm = await this.azure.readVm(await account(hold.accountId), hold.targetVm);
          if (!vm) return { state: 'absent' };
          return { state: 'present', provisioning: vm.provisioningState ?? '', hasDisk: vm.dataDisks.some((d) => d.id.toLowerCase() === hold.diskIdLower) };
        } catch {
          return { state: 'unreadable' };
        }
      },
      readDisk: async (hold): Promise<DiskReading> => {
        try {
          const d = await this.azure.readResource(await account(hold.accountId), 'disk', hold.diskIdLower);
          // identity-bound: a different instance at the address means the HELD disk no longer exists
          if (!d || (d.instanceId && d.instanceId !== hold.instanceId)) return { state: 'gone' };
          return { state: 'present', deleting: (d.provisioningState ?? '').toLowerCase() === 'deleting', provisioningState: d.provisioningState, attachedTo: d.attachedTo };
        } catch {
          return { state: 'unreadable' };
        }
      },
    };
  }
}
