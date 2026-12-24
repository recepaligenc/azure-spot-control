import type { ClientSession } from 'mongodb';
import { ConflictException } from '@nestjs/common';
import type { MongoService } from '../../mongo/mongo.service';
import type { OrgContext } from '../../org/org.service';
import type { AccountDoc, MongoAccountsRepo } from '../../org/repos/accounts.repo';
import type { VmDoc, MongoVmsRepo } from '../../org/repos/vms.repo';
import { canonicalStopResource } from './evidence-store';
import type { StopPowerObservationStore, OwnershipLossObservation } from './power-observation';
import type { WorkerObservationRead } from './worker-observation';

/** Own-account history only. A prior identity-bound mirror is mandatory; foreign discoveries leave no history. */
export class TrustedStopHistory {
  constructor(private readonly mongo: MongoService, private readonly power: StopPowerObservationStore,
    private readonly accounts: MongoAccountsRepo, private readonly vms: MongoVmsRepo) {}

  async lost(ctx: OrgContext, read: WorkerObservationRead, account: AccountDoc, prior: VmDoc,
    kind: OwnershipLossObservation['kind'], observedAt: Date, session?: ClientSession): Promise<boolean> {
    if (account.orgId !== ctx.orgId || prior.orgId !== ctx.orgId || prior.accountId !== account._id ||
      read.accountId !== account._id || canonicalStopResource(prior.azureId) !== read.resourceId ||
      read.resourceId.split('/')[2] !== account.subscriptionId.toLowerCase()) {
      throw new ConflictException('Ownership loss scope changed');
    }
    const write = async (tx: ClientSession) => {
      if (!await this.accounts.fenceStopCapture(ctx, account, tx)) return false;
      const result = await this.power.commitLoss(ctx, read.version, {
        observationId: read.observationId, accountId: read.accountId, resourceId: read.resourceId,
        readStartedAt: read.readStartedAt, observedAt, kind,
      }, fence => this.vms.fenceStopHistory(ctx, prior, read.readStartedAt, fence), tx);
      return result.outcome === 'written' || result.outcome === 'duplicate';
    };
    if (session && !session.inTransaction()) throw new ConflictException('Ownership loss requires an active transaction');
    return session ? write(session) : this.mongo.withTransaction(write);
  }
}
