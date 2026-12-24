import { ConflictException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { OrgContext } from '../../org/org.service';
import type { ClaimView } from '../../org/ownership/ownership-record';
import { azureRefFromId } from '../../org/ownership/ownership-record';
import type { OwnershipRepo } from '../../org/ownership/ownership.repo';
import type { MongoVmsRepo, VmDoc } from '../../org/repos/vms.repo';
import type { MongoAuditRepo } from '../../org/repos/audit.repo';
import { canonicalStopResource } from './evidence-store';
import { StopPowerObservationStore } from './power-observation';
import type { AccountDoc } from '../../org/repos/accounts.repo';
import type { TrustedStopHistory } from './trusted-history';

export interface WorkerObservationRead {
  accountId: string; resourceId: string; version: number; observationId: string; readStartedAt: Date;
}
class RefusedObservation extends Error {}
export class StopObservationFailure extends Error {
  constructor() { super('Durable stop observation could not be recorded'); this.name = 'StopObservationFailure'; }
}

/** Trusted worker composition, not a route or a marker writer. Existing source/account/nonce gates run first. */
export class WorkerStopObservation {
  constructor(private readonly power: StopPowerObservationStore, private readonly vms: MongoVmsRepo,
    private readonly ownership: OwnershipRepo, private readonly audit: MongoAuditRepo,
    private readonly history?: TrustedStopHistory) {}

  async lost(ctx: OrgContext, read: WorkerObservationRead, account: AccountDoc, prior: VmDoc,
    kind: 'nonce-mismatch' | 'source-gone', observedAt: Date): Promise<boolean> {
    if (!this.history) return false;
    try { return await this.history.lost(ctx, read, account, prior, kind, observedAt); }
    catch { throw new StopObservationFailure(); }
  }

  async prepare(ctx: OrgContext, accountId: string, resourceId: string): Promise<WorkerObservationRead> {
    try {
      const version = await this.power.prepare(ctx, accountId, resourceId);
      return { accountId, resourceId: canonicalStopResource(resourceId), version, observationId: randomUUID(), readStartedAt: new Date() };
    } catch { throw new StopObservationFailure(); }
  }

  async mirror(ctx: OrgContext, read: WorkerObservationRead, doc: Omit<VmDoc, 'orgId'>, vmId: string | null,
    observedAt: Date, discovery: { claim: ClaimView | null; readAt: Date } | null): Promise<boolean> {
    try { return await this.writeMirror(ctx, read, doc, vmId, observedAt, discovery); }
    catch { throw new StopObservationFailure(); }
  }

  private async writeMirror(ctx: OrgContext, read: WorkerObservationRead, doc: Omit<VmDoc, 'orgId'>, vmId: string | null,
    observedAt: Date, discovery: { claim: ClaimView | null; readAt: Date } | null): Promise<boolean> {
    if (doc.accountId !== read.accountId || canonicalStopResource(doc.azureId) !== read.resourceId) {
      throw new ConflictException('Observation scope changed during cloud read');
    }
    const input = { observationId: read.observationId, accountId: read.accountId, resourceId: read.resourceId,
      vmId, readStartedAt: read.readStartedAt, observedAt, powerState: doc.powerState,
      priority: doc.priority === 'spot' ? 'spot' as const : doc.priority === 'ondemand' ? 'regular' as const : null };
    if (!discovery) {
      const result = await this.power.commit(ctx, read.version, input,
        (session, token) => this.vms.mirrorPowerObservation(ctx, doc, token, session, async () => {
          await this.audit.append(ctx, { actorUserId: 'system:reconcile', action: 'box-replaced', vmAzureId: doc.azureId,
            detail: 'a different VM instance now exists at this address; the record follows it',
            providerEventId: `stop-observation:${read.observationId}:replacement` }, session);
        }));
      // A replayed pass must not act on a row removed/replaced after the original commit.
      return result.outcome === 'written';
    }
    const azure = azureRefFromId(doc.azureId);
    if (!azure) throw new ConflictException('Observation requires a canonical VM identity');
    try {
      const result = await this.ownership.fenceObservation({ orgId: ctx.orgId, accountId: doc.accountId,
        azure, observed: discovery.claim, readAt: discovery.readAt }, async session => {
        const observed = await this.power.commit(ctx, read.version, input,
          (tx, token) => this.vms.insertPowerObservation(ctx, doc, token, tx), session);
        if (observed.outcome !== 'written') throw new RefusedObservation();
      });
      return result === 'written';
    } catch (error) {
      if (error instanceof RefusedObservation) return false;
      throw error;
    }
  }
}
