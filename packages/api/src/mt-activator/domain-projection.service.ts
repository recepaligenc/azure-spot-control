import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { ClientSession, Document } from 'mongodb';
import type { DomainEventV1 } from '@idlezero/contracts';
import { MongoService } from '../mongo/mongo.service';
import { OrgStore } from '../org/org-store';
import type { OrgContext } from '../org/org.service';
import { MongoAuditRepo } from '../org/repos/audit.repo';
import { eventBytes, retryDelayMs, safeEventId } from '../org/mt-domains/outbox-policy';
import { WAKE_STORE, type WakeStore, type DefaultWakeStore } from './wake-store';
import { DomainBindingMaterializer, PermanentProjectionError, type BindingMaterial } from './domain-binding-materializer';
import { canonicalizeHost } from './wake-decision';

interface ProjectionEvent extends Document {
  _id: string; orgId: string; digest: string; event: DomainEventV1;
  state: 'pending' | 'applied' | 'quarantined'; attempts: number; revision: number; nextAttemptAt: Date; code?: string | null;
}
const digestOf = (e: DomainEventV1) => createHash('sha256').update(JSON.stringify(Object.keys(e).sort().map(k => [k, e[k as keyof DomainEventV1]]))).digest('hex');
const context = (orgId: string): OrgContext => ({ orgId, userId: 'system:domain-projection', role: 'org-admin', subtreeIds: [orgId] });

/** Durable consumer effects and event-id acknowledgement are ONE transaction; no TTL on ordering watermarks or dedupe facts. */
@Injectable()
export class DomainProjectionService {
  private cursor = 0;
  constructor(@Inject(WAKE_STORE) private readonly store: WakeStore, private readonly source: OrgStore,
    private readonly mongo: MongoService, private readonly audit: MongoAuditRepo,
    private readonly materializer: DomainBindingMaterializer) {}
  private events(orgId: string) { return this.store.for(orgId).collection<ProjectionEvent>('domain_projection_events'); }
  private states(orgId: string) { return this.store.for(orgId).collection('domain_projection'); }
  private hosts(orgId: string) { return this.store.for(orgId).collection('host_registry'); }

  /** Kafka key/header agreement is necessary, never sufficient authority for a routing effect. */
  async consume(orgId: string, payload: unknown, headerOrgId: string, headerEventId: string): Promise<string> {
    if (!/^[a-z0-9]+$/i.test(orgId) || orgId !== headerOrgId) throw new PermanentProjectionError('invalid-envelope');
    const e = payload as DomainEventV1;
    try { eventBytes(orgId, { _id: headerEventId, orgId, type: e?.type, payload: e }); }
    catch { throw new PermanentProjectionError('invalid-envelope'); }
    if (!await this.mongo.registryCollection('orgs').findOne({ _id: orgId, suspendedAt: null } as never)) throw new PermanentProjectionError('inactive-organization');
    await (this.store as DefaultWakeStore).ensureProvisioned?.(orgId);
    await this.source.ensureProvisioned(orgId);
    const digest = digestOf(e), rows = this.events(orgId);
    try {
      await rows.updateOne({ _id: e.eventId } as never, { $setOnInsert: { orgId, digest, event: e, state: 'pending', attempts: 0, revision: 0, nextAttemptAt: new Date() } }, { upsert: true });
    } catch (error) { if ((error as { code?: number }).code !== 11000) throw error; }
    const row = await rows.findOne({ _id: e.eventId } as never);
    if (!row || row.orgId !== orgId || row.digest !== digest) throw new PermanentProjectionError('event-id-collision');
    if (row.state !== 'pending') return row.state === 'applied' ? 'duplicate' : 'quarantined';
    if (row.nextAttemptAt.getTime() > Date.now()) throw new Error('projection-retry-scheduled');
    try {
      const snapshot = await this.authority(orgId, e);
      const material = snapshot.current && e.type === 'domain.box-mapped.v1' && e.enabled
        ? await this.materializer.read(context(orgId), e) : null;
      return await this.apply(orgId, row, snapshot, material);
    } catch (error) {
      if (error instanceof PermanentProjectionError) {
        await this.quarantine(orgId, row, error.code); return 'quarantined';
      }
      await this.mongo.withTransaction(async session => {
        const changed = await rows.updateOne({ _id: row._id, digest, state: 'pending', revision: row.revision, attempts: row.attempts } as never,
          { $inc: { attempts: 1 }, $set: { nextAttemptAt: new Date(Date.now() + retryDelayMs(row.attempts + 1)), code: 'dependency-unavailable' } }, { session });
        if (changed.modifiedCount !== 1) return;
        await this.disablePrior(orgId, row.event, session);
        if (row.attempts === 0) {
          const ctx = context(orgId);
          await this.audit.append(ctx, { actorUserId: ctx.userId, action: 'domain-projection-failed', providerEventId: `domain-projection-deferred:${row._id}:${row.revision}`,
            detail: 'Routing projection paused; dependency unavailable. Automatic retry remains scheduled.' }, session);
        }
      });
      throw new Error('projection-deferred'); // sanitized; Kafka must not acknowledge an uncommitted effect.
    }
  }

  private async authority(orgId: string, event: DomainEventV1, session?: ClientSession) {
    const repo = this.source.for(orgId);
    const domain = await repo.collection('domains').findOne({ _id: event.domainId } as never, { session });
    if (!domain || domain.orgId !== orgId || !Number.isSafeInteger(domain.ownershipEpoch)) throw new PermanentProjectionError('domain-authority-missing');
    if (Number(domain.ownershipEpoch) < event.ownershipEpoch) throw new PermanentProjectionError('future-ownership-epoch');
    let current = Number(domain.ownershipEpoch) === event.ownershipEpoch;
    let mapping: Document | null = null;
    if (event.type === 'domain.box-mapped.v1' || event.type === 'domain.box-unmapped.v1') {
      const canonical = canonicalizeHost({ host: event.host });
      if (typeof domain.domain !== 'string' || !event.host.endsWith('.' + domain.domain) || !canonical.ok
          || canonical.host !== event.host) throw new PermanentProjectionError('host-authority-mismatch');
      mapping = await repo.collection('box_mappings').findOne({ _id: event.host } as never, { session });
      const revision = await repo.collection('host_revisions').findOne({ _id: event.host } as never, { session });
      if (!revision || revision.orgId !== orgId || Number(revision.revision) < event.mappingRevision) throw new PermanentProjectionError('mapping-authority-missing');
      current &&= Number(revision.revision) === event.mappingRevision;
      if (current && event.type === 'domain.box-mapped.v1' && (!mapping || mapping.orgId !== orgId || mapping.domainId !== event.domainId
          || mapping.accountId !== event.accountId || mapping.boxAzureId !== event.boxAzureId || mapping.enabled !== event.enabled
          || Number(mapping.mappingRevision) !== event.mappingRevision || domain.accountId !== event.accountId)) throw new PermanentProjectionError('mapping-authority-mismatch');
      if (current && event.type === 'domain.box-unmapped.v1' && mapping) throw new PermanentProjectionError('unmap-authority-mismatch');
    }
    if (event.type === 'domain.verified.v1' && (domain.accountId !== event.accountId || domain.ownership !== 'verified')) current = false;
    if (event.type === 'domain.unverified.v1' && !['unverified', 'released'].includes(String(domain.ownership))) current = false;
    return { current, accountId: String(domain.accountId), epoch: Number(domain.ownershipEpoch), ownership: String(domain.ownership),
      stamp: JSON.stringify([domain.accountId, domain.ownershipEpoch, domain.ownership, mapping?.accountId, mapping?.boxAzureId, mapping?.mappingRevision, mapping?.enabled]) };
  }

  private async version(orgId: string, accountId: string, session: ClientSession): Promise<number> {
    const id = `account:${accountId}`, states = this.states(orgId);
    const old = await states.findOne({ _id: id } as never, { session });
    const highest = await this.hosts(orgId).find({ accountId } as never, { session }).sort({ registryVersion: -1 }).limit(1).toArray();
    const version = Math.max(Number(old?.registryVersion ?? 0), Number(highest[0]?.registryVersion ?? 0)) + 1;
    await states.updateOne({ _id: id } as never, { $set: { orgId, accountId, registryVersion: version } }, { upsert: true, session });
    return version;
  }

  private async apply(orgId: string, row: ProjectionEvent, snapshot: Awaited<ReturnType<DomainProjectionService['authority']>>, material: BindingMaterial | null) {
    return this.mongo.withTransaction(async session => {
      const stored = await this.events(orgId).findOne({ _id: row._id } as never, { session });
      if (stored?.state === 'applied') return 'duplicate';
      if (!stored || stored.state !== 'pending' || stored.digest !== row.digest || stored.revision !== row.revision) throw new ConflictException('Projection changed');
      if ((await this.authority(orgId, row.event, session)).stamp !== snapshot.stamp) throw new Error('Source changed');
      const event = row.event, states = this.states(orgId), id = `domain:${event.domainId}`;
      const domain = await states.findOne({ _id: id } as never, { session });
      let epoch = Number(domain?.ownershipEpoch ?? -1), ownership = String(domain?.ownership ?? 'unverified');
      if (snapshot.current) {
        if (event.type === 'domain.verified.v1' && event.ownershipEpoch > epoch) { epoch = event.ownershipEpoch; ownership = 'verified'; }
        if (event.type === 'domain.unverified.v1' && event.ownershipEpoch >= epoch) { epoch = event.ownershipEpoch; ownership = 'unverified'; }
        // Touching the domain guard serializes maps against concurrent ownership changes across processes.
        await states.updateOne({ _id: id } as never, { $set: { orgId, accountId: snapshot.accountId, ownershipEpoch: epoch, ownership }, $inc: { generation: 1 } }, { upsert: true, session });
        const version = await this.version(orgId, snapshot.accountId, session);
        if (event.type === 'domain.verified.v1' || event.type === 'domain.unverified.v1') {
          // Keep the stored flag safe even for a rollback reader that predates epoch-aware getByHost().
          const accounts = await this.hosts(orgId).distinct('accountId', { orgId, sourceDomainId: event.domainId } as never, { session });
          for (const accountId of accounts) {
            if (typeof accountId !== 'string') continue;
            const registryVersion = accountId === snapshot.accountId ? version : await this.version(orgId, accountId, session);
            await this.hosts(orgId).updateMany({ orgId, sourceDomainId: event.domainId, accountId } as never,
              [{ $set: { enabled: { $and: [ownership === 'verified', { $eq: ['$projectionEpoch', epoch] },
                { $eq: ['$projectionReady', true] }, { $ne: ['$projectionBlocked', true] }] }, registryVersion } }], { session });
          }
        }
        if ((event.type === 'domain.box-mapped.v1' || event.type === 'domain.box-unmapped.v1') && event.ownershipEpoch >= epoch) {
          const prior = await this.hosts(orgId).findOne({ _id: event.host } as never, { session });
          const sameDomain = prior?.sourceDomainId === event.domainId;
          const stale = sameDomain && (Number(prior?.projectionEpoch) > event.ownershipEpoch
            || (Number(prior?.projectionEpoch) === event.ownershipEpoch && (Number(prior?.mappingRevision) > event.mappingRevision || (Number(prior?.mappingRevision) === event.mappingRevision && !prior?.projectionBlocked))));
          if (!stale) {
            const mapped = event.type === 'domain.box-mapped.v1';
            await this.hosts(orgId).updateOne({ _id: event.host } as never, { $set: { orgId, sourceDomainId: event.domainId,
              accountId: snapshot.accountId, projectionEpoch: event.ownershipEpoch, mappingRevision: event.mappingRevision,
              registryVersion: version, boxAzureId: mapped ? event.boxAzureId : String(prior?.boxAzureId ?? ''),
              projectionReady: mapped && event.enabled && material !== null,
              enabled: mapped && event.enabled && material !== null && ownership === 'verified' && epoch === event.ownershipEpoch, projectionBlocked: false,
              ...(material ? { upstream: material.upstream, signatureKid: material.signatureKid } : {}),
            } }, { upsert: true, session });
          }
        }
      }
      await this.events(orgId).updateOne({ _id: row._id, state: 'pending', revision: row.revision } as never,
        { $set: { state: 'applied', appliedAt: new Date(), code: snapshot.current ? null : 'stale-source-event' } }, { session });
      return snapshot.current ? 'applied' : 'stale';
    });
  }

  private async disablePrior(orgId: string, event: DomainEventV1, session: ClientSession) {
      // A newly authoritative map with missing prerequisites must not leave an older route active.
      // Re-check source authority so a forged/obsolete event cannot disable another mapping.
      if (event.type === 'domain.box-mapped.v1') {
        let current = false;
        try { current = (await this.authority(orgId, event, session)).current; }
        catch (error) { if (!(error instanceof PermanentProjectionError)) throw error; }
        const prior = current ? await this.hosts(orgId).findOne({ _id: event.host } as never, { session }) : null;
        if (prior && (prior.enabled || !prior.projectionBlocked) && prior.orgId === orgId && typeof prior.accountId === 'string'
            && Number(prior.mappingRevision ?? -1) <= event.mappingRevision) {
          const registryVersion = await this.version(orgId, String(prior.accountId), session);
          await this.hosts(orgId).updateOne({ _id: event.host } as never,
            { $set: { enabled: false, projectionBlocked: true, registryVersion } }, { session });
        }
      }
  }

  private async quarantine(orgId: string, row: ProjectionEvent, code: string) {
    await this.mongo.withTransaction(async session => {
      const changed = await this.events(orgId).findOneAndUpdate({ _id: row._id, digest: row.digest, state: 'pending', revision: row.revision } as never,
        { $set: { state: 'quarantined', code }, $inc: { revision: 1 } }, { session, returnDocument: 'after' });
      if (!changed) return;
      await this.disablePrior(orgId, row.event, session);
      const ctx = context(orgId);
      await this.audit.append(ctx, { actorUserId: ctx.userId, action: 'domain-projection-failed', providerEventId: `domain-projection:${row._id}:${changed.revision}`,
        detail: `Routing projection paused; reason=${code}. An authorized operator must review and retry.` }, session);
    });
  }

  async drain(): Promise<void> {
    const orgs = await this.mongo.registryCollection('orgs').find({ suspendedAt: null }, { projection: { _id: 1 } }).sort({ _id: 1 }).toArray();
    const selected = Array.from({ length: Math.min(100, orgs.length) }, (_, i) => orgs[(this.cursor + i) % orgs.length]);
    this.cursor = orgs.length ? (this.cursor + selected.length) % orgs.length : 0;
    for (const org of selected) {
      const id = String(org._id); if (!/^[a-z0-9]+$/i.test(id)) continue;
      const pending = await this.events(id).find({ state: 'pending', nextAttemptAt: { $lte: new Date() } } as never).sort({ nextAttemptAt: 1 }).limit(10).toArray();
      for (const row of pending) { try { await this.consume(id, row.event, id, row._id); } catch { /* durable retry remains */ } }
    }
  }
  async status(ctx: OrgContext) {
    this.authorize(ctx);
    const rows = this.events(ctx.orgId);
    return { enabled: process.env.DOMAIN_CONSUMER_ENABLED === 'true', pending: await rows.countDocuments({ state: 'pending' } as never),
      quarantined: await rows.countDocuments({ state: 'quarantined' } as never), failed: await rows.find({ state: 'quarantined' } as never,
        { projection: { _id: 1, revision: 1, code: 1 } }).sort({ _id: 1 }).limit(50).toArray() };
  }
  async retry(ctx: OrgContext, id: string, revision: number, reason: string) {
    this.authorize(ctx);
    if (!safeEventId(id) || !Number.isSafeInteger(revision) || revision < 1 || typeof reason !== 'string' || !reason.trim() || reason.length > 500) throw new BadRequestException('Invalid replay request');
    await this.mongo.withTransaction(async session => {
      if (!await this.events(ctx.orgId).findOne({ _id: id } as never, { session })) throw new NotFoundException('No such projection event');
      const changed = await this.events(ctx.orgId).updateOne({ _id: id, orgId: ctx.orgId, state: 'quarantined', revision } as never,
        { $set: { state: 'pending', nextAttemptAt: new Date(), code: null } }, { session });
      if (changed.modifiedCount !== 1) throw new ConflictException('Projection event changed');
      await this.audit.append(ctx, { actorUserId: ctx.userId, action: 'domain-projection-retry', providerEventId: `domain-projection-retry:${id}:${revision}`, detail: reason.trim() }, session);
    });
  }
  private authorize(ctx: OrgContext) { if (!['org-admin', 'operator'].includes(ctx.role)) throw new ForbiddenException('Operator role required'); }
}
