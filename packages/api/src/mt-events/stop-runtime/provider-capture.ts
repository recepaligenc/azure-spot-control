import { randomUUID } from 'node:crypto';
import { ConflictException } from '@nestjs/common';
import type { MongoService } from '../../mongo/mongo.service';
import type { MongoAccountsRepo, AccountDoc } from '../../org/repos/accounts.repo';
import type { OrgContext } from '../../org/org.service';
import type { ManagedVm } from '../../azure/vm-tags';
import { vmBelongsToOrgAccount } from '../../azure/spot-org-gate';
import { MongoEventRecordsRepo, MongoEventSourceRegistry, type EventRecordDoc, type EventSourceDoc } from '../event-store';
import { accountScopeIdOf, boxResourceIdOf, type NormalizedProviderEvent } from '../provider-event-adapter';
import { DurableCauseStore, canonicalStopResource, ExpiredCause } from './evidence-store';
import { causeDigest } from './normalization';
import { factsFromAzureEvent } from './provider-facts';
import type { MongoVmsRepo, VmDoc } from '../../org/repos/vms.repo';
import type { StopPowerObservationStore } from './power-observation';
import type { TrustedStopHistory } from './trusted-history';
import type { WorkerObservationRead } from './worker-observation';

export interface ProviderHistoryRead { read: WorkerObservationRead; prior: VmDoc }

/** Local trusted ingestion composition. Creates facts/receipt, never marker, audit or notification effects. */
export class ProviderStopCapture {
  constructor(private readonly mongo: MongoService, private readonly records: MongoEventRecordsRepo,
    private readonly sources: MongoEventSourceRegistry, private readonly accounts: MongoAccountsRepo,
    private readonly causes: DurableCauseStore,
    private readonly history?: { vms: MongoVmsRepo; power: StopPowerObservationStore; trusted: TrustedStopHistory }) {}

  async prepareHistory(ctx: OrgContext, account: AccountDoc, resource: string): Promise<ProviderHistoryRead | null> {
    if (!this.history) return null;
    const resourceId = canonicalStopResource(resource);
    const prior = await this.history.vms.uniqueStopHistoryMirror(ctx, resourceId);
    if (!prior || prior.accountId !== account._id || !prior.vmId || !prior.vmIdSeenAt) return null;
    const version = await this.history.power.prepare(ctx, account._id, resourceId);
    return { prior, read: { accountId: account._id, resourceId, version, observationId: randomUUID(), readStartedAt: new Date() } };
  }

  /** Fresh nonce rejection can close OUR prior history; it admits no foreign provider facts. */
  async ownershipLost(ctx: OrgContext, source: EventSourceDoc, account: AccountDoc, record: EventRecordDoc,
    live: ManagedVm, prepared: ProviderHistoryRead | null, observedAt: Date, namePrefix?: string): Promise<boolean> {
    const gate = vmBelongsToOrgAccount({ name: live.name, tags: live.tags }, account.spOrgNonce, namePrefix);
    if (!this.history || !prepared || !['no-org-tag', 'other-org'].includes(gate.reason)) return true;
    if (source.provider !== 'azure' || source.orgId !== ctx.orgId || account.orgId !== ctx.orgId || record.orgId !== ctx.orgId ||
      source._id !== record.endpointId || source.accountId !== account._id || record.accountId !== account._id ||
      source.subscriptionId !== account.subscriptionId || canonicalStopResource(live.azureId) !== prepared.read.resourceId ||
      canonicalStopResource(record.vmAzureId ?? '') !== prepared.read.resourceId ||
      prepared.read.resourceId.split('/')[2] !== account.subscriptionId.toLowerCase()) {
      throw new ConflictException('Event ownership loss binding changed');
    }
    return this.mongo.withTransaction(async session => {
      const current = await this.records.fenceStopCapture(record, session);
      if (!current) return false;
      if (!await this.sources.fenceStopCapture(source, session) || !await this.accounts.fenceStopCapture(ctx, account, session)) {
        throw new ConflictException('Event ownership loss source or account changed');
      }
      const event = current.normalized as unknown as NormalizedProviderEvent, sourceDigest = causeDigest(event);
      if (canonicalStopResource(boxResourceIdOf(event)) !== prepared.read.resourceId || accountScopeIdOf(event) !== source.subscriptionId ||
        event.providerEventId !== current.providerEventId) throw new ConflictException('Event ownership loss resource changed');
      if (current.stopCapture) {
        if (current.stopCapture.sourceDigest !== sourceDigest) throw new ConflictException('Captured event facts changed');
        return true;
      }
      if (!current.stopCapturePending) throw new ConflictException('Event has no durable capture obligation');
      if (!await this.history!.trusted.lost(ctx, prepared.read, account, prepared.prior, 'nonce-mismatch', observedAt, session)) return false;
      await this.records.recordStopCapture(ctx.orgId, current._id, { version: 1, sourceDigest, evidenceIds: [],
        limitations: ['ownership-lost:history-only'], recordedAt: observedAt }, session);
      return true;
    });
  }

  async capture(ctx: OrgContext, source: EventSourceDoc, account: AccountDoc, record: EventRecordDoc,
    live: ManagedVm, namePrefix?: string): Promise<boolean> {
    if (source.provider !== 'azure' || source.orgId !== ctx.orgId || account.orgId !== ctx.orgId || record.orgId !== ctx.orgId ||
      source._id !== record.endpointId || source.accountId !== account._id || record.accountId !== account._id ||
      source.subscriptionId !== account.subscriptionId || !vmBelongsToOrgAccount({ name: live.name, tags: live.tags }, account.spOrgNonce, namePrefix).ok) {
      throw new ConflictException('Event capture binding could not be verified');
    }
    return this.mongo.withTransaction(async session => {
      const current = await this.records.fenceStopCapture(record, session);
      if (!current) return false;
      if (!await this.sources.fenceStopCapture(source, session) || !await this.accounts.fenceStopCapture(ctx, account, session)) {
        throw new ConflictException('Event capture binding changed');
      }
      const event = current.normalized as unknown as NormalizedProviderEvent;
      const resourceId = canonicalStopResource(boxResourceIdOf(event));
      if (accountScopeIdOf(event) !== source.subscriptionId || resourceId.split('/')[2] !== source.subscriptionId.toLowerCase() ||
        event.providerEventId !== current.providerEventId ||
        canonicalStopResource(live.azureId) !== resourceId || canonicalStopResource(current.vmAzureId ?? '') !== resourceId) {
        throw new ConflictException('Event capture resource could not be verified');
      }
      const sourceDigest = causeDigest(event);
      if (current.stopCapture) {
        if (current.stopCapture.sourceDigest !== sourceDigest) throw new ConflictException('Captured event facts changed');
        return true;
      }
      if (!current.stopCapturePending) throw new ConflictException('Event has no durable capture obligation');
      // Only the exact configured principal is ours; legacy display hints are not proof of app attribution.
      const caller = !event.callerAppId || !account.spClientId ? 'absent' : event.callerAppId === account.spClientId ? 'app' : 'customer';
      const normalized = factsFromAzureEvent(event, caller), evidenceIds: string[] = [], limitations: string[] = [...normalized.limitations];
      for (const facts of normalized.facts) {
        try {
          const result = await this.causes.capture(ctx, { accountId: account._id, resourceId, sourceId: source._id,
            providerEventId: event.providerEventId, sourceDigest, facts }, session);
          evidenceIds.push(result.event._id);
        } catch (error) {
          if (!(error instanceof ExpiredCause)) throw error;
          evidenceIds.push(error.evidenceId);
          if (!limitations.includes('retention-horizon')) limitations.push('retention-horizon');
        }
      }
      await this.records.recordStopCapture(ctx.orgId, current._id, { version: 1, sourceDigest, evidenceIds,
        limitations, recordedAt: new Date() }, session);
      return true;
    });
  }
}
