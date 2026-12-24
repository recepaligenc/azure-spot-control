import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import { AzureComputeService } from '../../azure/azure-compute.service';
import { SafeAzureError, safeAzureMessage } from '../../azure/azure-error';
import { InFlight } from '../../common/in-flight';
import { MongoService } from '../../mongo/mongo.service';
import { OrgService, type OrgContext } from '../org.service';
import { MongoAccountsRepo } from '../repos/accounts.repo';
import { MongoVmsRepo } from '../repos/vms.repo';
import { MtAzureCredentialFactory } from '../mt-reconcile/mt-azure-credential.factory';
import { trustedScopeForWorkerIteration } from '../trusted-org-scope';
import { OwnershipRepo } from './ownership.repo';
import { OwnershipOperationsService, observeVm } from './ownership-operations.service';

const INTERVAL = 'ownership-settlement';
export interface SettlementResult { scanned: number; settled: number; blocked: number; failed: number }

/** Read-only cloud observer. An unknown tag write is never resent or advanced by this worker. */
@Injectable()
export class OwnershipSettlementService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger(OwnershipSettlementService.name);
  private readonly inFlight = new InFlight();
  private readonly cursors = new Map<string, string>();
  private running = false;
  private last: SettlementResult = { scanned: 0, settled: 0, blocked: 0, failed: 0 };

  constructor(
    private readonly mongo: MongoService,
    private readonly orgs: OrgService,
    private readonly repo: OwnershipRepo,
    private readonly ops: OwnershipOperationsService,
    private readonly accounts: MongoAccountsRepo,
    private readonly credentials: MtAzureCredentialFactory,
    @Inject(AzureComputeService) private readonly compute: Pick<AzureComputeService, 'getVmIdentityTags'>,
    private readonly scheduler: SchedulerRegistry,
    private readonly vms: MongoVmsRepo,
  ) {}

  onApplicationBootstrap(): void {
    if (process.env.NODE_ENV === 'test' || !this.mongo.isConnected() || this.inFlight.stopping || this.scheduler.doesExist('interval', INTERVAL)) return;
    this.scheduler.addInterval(INTERVAL, setInterval(() => void this.runOnce(), 60_000));
    void this.runOnce();
  }

  async onModuleDestroy(): Promise<void> {
    if (this.scheduler.doesExist('interval', INTERVAL)) this.scheduler.deleteInterval(INTERVAL);
    await this.inFlight.stopAndDrain();
  }

  getStatus(): SettlementResult & { running: boolean } { return { ...this.last, running: this.running }; }

  async runOnce(): Promise<SettlementResult> {
    const result: SettlementResult = { scanned: 0, settled: 0, blocked: 0, failed: 0 };
    if (this.running || !this.mongo.isConnected()) return result;
    const end = this.inFlight.begin();
    if (!end) return result;
    this.running = true;
    try {
      const orgIds = await this.orgs.listActiveOrgIds();
      for (const orgId of orgIds) {
        if (this.inFlight.stopping) break;
        const ctx: OrgContext = { userId: 'system:ownership-settlement', orgId, role: 'system', subtreeIds: [orgId] };
        try {
          let rows = await this.repo.dueUnknown(ctx, this.cursors.get(orgId) ?? null);
          if (!rows.length && this.cursors.has(orgId)) {
            this.cursors.delete(orgId);
            rows = await this.repo.dueUnknown(ctx, null);
          }
          // Cursor advances even on unreadable accounts: a permanently failing row cannot starve later ones.
          for (const doc of rows) {
            if (this.inFlight.stopping) break;
            this.cursors.set(orgId, doc._id);
            result.scanned++;
            try {
              const account = doc.accountId ? await this.accounts.get(ctx, doc.accountId) : null;
              if (doc.orgId !== orgId || !account || account.orgId !== orgId || (account.provider && account.provider !== 'azure')
                || account.subscriptionId.toLowerCase() !== doc.azure.subscriptionId.toLowerCase()
                || (account.scopeRg && account.scopeRg.toLowerCase() !== doc.azure.resourceGroup.toLowerCase())) {
                result.blocked++; continue;
              }
              const ref = await this.credentials.toAccountRef(trustedScopeForWorkerIteration(orgId), account);
              const mirror = await this.vms.getByAzureIdAnyCase(ctx, doc._id);
              if (mirror && mirror.accountId !== doc.accountId) { result.blocked++; continue; }
              const settled = await this.ops.settleOnly(ctx, doc, async () => {
                const identity = await this.compute.getVmIdentityTags(ref, doc.azure.resourceGroup, doc.azure.name);
                if (this.inFlight.stopping) throw new SafeAzureError('settlement is stopping');
                if (identity && (identity.azureId.toLowerCase() !== doc._id || (doc.azure.instanceId && identity.instanceId !== doc.azure.instanceId))) {
                  throw new SafeAzureError('resource identity changed — settlement refused');
                }
                // Reuse the exact successful read; do not open a second observation window.
                return observeVm({ getVmIdentityTags: async () => identity } as Pick<AzureComputeService, 'getVmIdentityTags'>,
                  ref, doc.azure.resourceGroup, doc.azure.name, account.spOrgNonce);
              }, mirror?.azureId ?? doc.azure.resourceId);
              if (settled) result.settled++; else result.blocked++;
            } catch (err) {
              result.failed++;
              this.log.warn(`ownership settlement remains unresolved: ${safeAzureMessage(err)}`);
            }
          }
        } catch (err) {
          result.failed++;
          this.log.warn(`ownership settlement scan failed: ${safeAzureMessage(err)}`);
        }
      }
      for (const orgId of this.cursors.keys()) if (!orgIds.includes(orgId)) this.cursors.delete(orgId);
    } catch (err) {
      result.failed++;
      this.log.warn(`ownership settlement pass failed: ${safeAzureMessage(err)}`);
    } finally { this.last = result; this.running = false; end(); }
    return result;
  }
}
