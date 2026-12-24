import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { CloudIntentInputV1, CloudIntentResultV1, CloudOverrideInputV1, CloudPowerResolveV1, CloudScheduleInputV1, CloudScheduleViewV1 } from '../../../../contracts/src/cloud-connections';
import { AwsControlSdk } from '../../providers/aws/aws-control-sdk';
import { AwsIntentWriteRejected, AwsScheduleSdk, awsIntentPatch, type AwsIntentPatch } from '../../providers/aws/aws-schedule-sdk';
import { awsIntentAfter } from '../../providers/aws/aws-schedule-intent';
import { awsVmTarget } from '../../providers/cloud-vm-details';
import { effectiveOverride } from '../../reconcile-shared/desired-state';
import type { OrgContext } from '../org.service';
import { MongoAuditRepo } from '../repos/audit.repo';
import { CloudConnectionsRepo, type CloudConnectionDoc } from './cloud-connections.repo';
import { CloudPowerRepo, type CloudPowerRecord } from './cloud-power.repo';
import { AwsDispatchNotSent, isAdapterUnavailable } from '../../providers/aws/aws-adapter-client';
import { CloudScheduleAuthorityService } from './cloud-schedule-authority.service';

@Injectable()
export class CloudScheduleService {
  private readonly busy = new Set<string>();
  private readonly logger = new Logger(CloudScheduleService.name);
  constructor(private readonly connections: CloudConnectionsRepo, private readonly ops: CloudPowerRepo,
    private readonly sdk: AwsScheduleSdk, private readonly power: AwsControlSdk,
    private readonly authority: CloudScheduleAuthorityService, private readonly audit: MongoAuditRepo) {}
  private async connection(ctx: OrgContext, id: string, journalOnly = false): Promise<CloudConnectionDoc> {
    if (!/^cc[a-f0-9]{24}$/.test(id)) throw new NotFoundException('Connection not found');
    const doc = await this.connections.get(ctx, id);
    if (!doc || doc.orgId !== ctx.orgId) throw new NotFoundException('Connection not found');
    if (doc.provider !== 'aws' || (!journalOnly && doc.status !== 'connected')) throw new ConflictException('An active AWS connection is required'); return doc;
  }
  private available(doc: CloudConnectionDoc): boolean {
    return this.sdk.enabled() && this.power.enabled() && this.sdk.configured() && doc.status === 'connected'
      && doc.aws?.control?.status === 'verified' && doc.aws?.schedule?.status === 'verified';
  }
  safe(record: CloudPowerRecord): CloudIntentResultV1 {
    if (record.action !== 'schedule' && record.action !== 'override') throw new NotFoundException('Schedule request not found');
    return { requestId: record.requestId, connectionId: record.connectionId, resourceId: record.resourceId, action: record.action, status: record.status,
      code: record.code, at: record.at, commandVersion: record.powerVersion, intentRevision: record.intent?.afterRevision ?? null };
  }
  private async event(ctx: OrgContext, record: CloudPowerRecord): Promise<void> {
    try { await this.audit.append(ctx, { actorUserId: record.actorUserId, action: 'cloud.intent.' + record.status,
      detail: `${record.connectionId} ${record.requestId} ${record.action}`, providerEventId: `cloud-intent:${record.requestId}:${record.status}` }); }
    catch { this.logger.warn('AWS intent audit projection unavailable; durable command retained'); }
  }
  async view(ctx: OrgContext, id: string, resourceId: string): Promise<CloudScheduleViewV1> {
    const doc = await this.connection(ctx, id); awsVmTarget(doc, resourceId);
    const pending = await this.ops.pending(ctx, id, resourceId), head = await this.ops.head(ctx, resourceId);
    const result: CloudScheduleViewV1 = { connectionId: id, generation: doc.generation, resourceId, commandVersion: pending.version,
      available: false, code: 'schedule-disabled-or-unverified', revision: null, schedule: null, manualOverride: null, manualOverrideUntil: null,
      authority: head?.automation ? 'paused' : 'none', pending: pending.pending && ['schedule', 'override'].includes(pending.pending.action) ? this.safe(pending.pending) : null, observedAt: null,
      ...(pending.pending ? { blocker: { requestId: pending.pending.requestId, action: pending.pending.action, status: pending.pending.status } } : {}) };
    if (!this.available(doc)) return result;
    const observed = await this.sdk.observe(doc, resourceId, await this.authority.fallbackTz(ctx));
    if (!await this.connections.active(ctx, id, doc.generation)) throw new ConflictException('Connection changed while reading AWS schedule');
    result.available = true; result.observedAt = observed.observedAt;
    if (observed.intent.status !== 'ready') { result.code = observed.intent.code; return result; }
    const intent = observed.intent; result.code = null; result.revision = intent.revision; result.schedule = { ...intent.schedule, tz: intent.tz };
    result.manualOverride = effectiveOverride(intent.tags, Date.now()); result.manualOverrideUntil = result.manualOverride === 'none' ? null : intent.tags.manualOverrideUntil || null;
    const approval = head?.automation;
    if (approval?.state === 'approved' && approval.connectionId === id && approval.generation === doc.generation && approval.nonce === doc.aws!.control!.nonce
        && approval.revision === intent.revision) result.authority = 'approved';
    return result;
  }
  async save(ctx: OrgContext, id: string, input: CloudScheduleInputV1) {
    if (!input.schedule || (input.schedule.enabled && input.acknowledgeComputeCharges !== true)) throw new BadRequestException('Acknowledge ongoing compute charges before enabling a schedule');
    return this.execute(ctx, id, input, { kind: 'schedule', schedule: input.schedule, tz: input.schedule.tz }, 'schedule');
  }
  async override(ctx: OrgContext, id: string, input: CloudOverrideInputV1) {
    if (input.override !== 'stop' && input.acknowledgeComputeCharges !== true) throw new BadRequestException('Acknowledge compute charges before running or resuming a schedule');
    return this.execute(ctx, id, input, { kind: 'override', override: input.override, requestId: input.requestId }, 'override');
  }
  private async execute(ctx: OrgContext, id: string, input: CloudIntentInputV1, value: AwsIntentPatch, action: 'schedule' | 'override') {
    const key = `${ctx.orgId}:${id}`;
    if (this.busy.has(key) || this.busy.size >= 50 || [...this.busy].filter(k => k.startsWith(`${ctx.orgId}:`)).length >= 5) throw new ConflictException('An AWS intent request is already running');
    this.busy.add(key);
    try { return await this.dispatch(ctx, id, input, value, action); } finally { this.busy.delete(key); }
  }
  private async dispatch(ctx: OrgContext, id: string, input: CloudIntentInputV1, value: AwsIntentPatch, action: 'schedule' | 'override') {
    await this.authority.actor(ctx); const doc = await this.connection(ctx, id);
    if (!this.available(doc)) throw new ServiceUnavailableException('AWS scheduling is disabled or unverified');
    if (!/^[a-f0-9]{32}$/.test(input.requestId) || !/^[a-f0-9]{64}$/.test(input.expectedRevision) || !Number.isSafeInteger(input.expectedCommandVersion)
        || input.expectedCommandVersion < 0 || input.expectedGeneration !== doc.generation || typeof input.acknowledgeComputeCharges !== 'boolean') throw new BadRequestException('Reload the current AWS schedule before acting');
    awsVmTarget(doc, input.resourceId); const patch = awsIntentPatch(value), existing = await this.ops.get(ctx, id, input.requestId);
    if (existing) {
      if (existing.action !== action || existing.actorUserId !== ctx.userId || existing.generation !== input.expectedGeneration || existing.resourceId !== input.resourceId
          || existing.powerVersion !== input.expectedCommandVersion + 1 || existing.intent?.expectedRevision !== input.expectedRevision
          || JSON.stringify(existing.intent.patch) !== JSON.stringify(patch) || existing.acknowledgeComputeCharges !== input.acknowledgeComputeCharges) throw new ConflictException('Request ID belongs to another intent');
      return this.safe(existing); // no provider call on replay, including unknown outcomes.
    }
    const tz = await this.authority.fallbackTz(ctx), observed = await this.sdk.observe(doc, input.resourceId, tz);
    if (observed.intent.status !== 'ready' || observed.intent.revision !== input.expectedRevision) throw new ConflictException('AWS schedule changed or is unreadable');
    const after = awsIntentAfter(observed.intent, patch), claimed = await this.ops.claimIntent(ctx, doc,
      { ...input, action, expectedPowerVersion: input.expectedCommandVersion }, { patch, expectedRevision: input.expectedRevision, afterRevision: after.revision, observed: false },
      this.sdk.path()); // pinned once for the write and every later recovery (plan §4)
    if (!claimed.fresh) return this.safe(claimed.record);
    const route = { path: claimed.record.adapterPath ?? 'node' as const, orgId: ctx.orgId, recordId: claimed.record.requestId };
    let result: CloudPowerRecord;
    try {
      const sent = await this.sdk.executeIntent(doc, input.resourceId, input.expectedRevision, value, tz, async () => {
        await this.authority.actor(ctx); if (!this.available(doc)) throw new ConflictException('AWS scheduling was disabled');
        await this.ops.fence(ctx, doc, claimed.record, 'intent');
      }, route);
      result = await this.ops.finish(ctx, claimed.record, sent.status, null, null);
    } catch (error) {
      const current = await this.ops.get(ctx, id, input.requestId); if (!current) throw new ServiceUnavailableException('Intent result unavailable; retain the request ID');
      const notSent = error instanceof AwsDispatchNotSent; // plan §3.3: explicit adapter answer, nothing was written
      const unknown = !!current.fencedAt && !(error instanceof AwsIntentWriteRejected) && !notSent;
      result = await this.ops.finish(ctx, current, unknown ? 'outcome-unknown' : 'failed', unknown ? 'intent-outcome-unknown' : notSent ? 'intent-not-sent'
        : isAdapterUnavailable(error) ? 'aws-adapter-unavailable' : 'intent-preflight-or-provider-refused', null);
      if (notSent) this.logger.warn(`aws dispatch not-sent request=${input.requestId} phase=intent reason=${error.reason}`);
    }
    await this.event(ctx, result); return this.safe(result);
  }
  async observe(ctx: OrgContext, id: string, requestId: string) {
    const doc = await this.connection(ctx, id, true), record = await this.ops.get(ctx, id, requestId);
    if (!/^[a-f0-9]{32}$/.test(requestId) || !record) throw new NotFoundException('Schedule request not found'); this.safe(record);
    let current = record;
    if (record.status === 'preparing' && !record.fencedAt && Date.now() - Date.parse(record.at) > 120000) current = await this.ops.cancelUnsent(ctx, record);
    if (this.available(doc) && doc.generation === current.generation && ['accepted', 'dispatching', 'outcome-unknown'].includes(current.status)) {
      const read = await this.sdk.observe(doc, current.resourceId, await this.authority.fallbackTz(ctx), current.adapterPath ?? 'node');
      if (!await this.connections.active(ctx, id, doc.generation)) throw new ConflictException('Connection changed during intent observation');
      if (read.intent.status === 'ready') current = await this.ops.observeIntent(ctx, current, read.intent.revision, await this.authority.observed(ctx, doc, current, read.intent));
    }
    await this.event(ctx, current); return this.safe(current);
  }
  async resolve(ctx: OrgContext, id: string, requestId: string, input: CloudPowerResolveV1) {
    const actor = await this.authority.actor(ctx); if (actor.role !== 'org-admin') throw new ForbiddenException('Workspace administrator required');
    const doc = await this.connection(ctx, id, true), record = await this.ops.get(ctx, id, requestId);
    if (!record || !/^[a-f0-9]{32}$/.test(requestId)) throw new NotFoundException('Schedule request not found'); this.safe(record);
    const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
    if (input.providerSettled !== true || input.expectedGeneration !== doc.generation || reason.length < 20 || reason.length > 500
        || [...reason].some(c => c.charCodeAt(0) === 127 || (c.charCodeAt(0) < 32 && !['\n', '\r', '\t'].includes(c)))) throw new BadRequestException('Confirm the earlier AWS write is settled and give a20–500character explanation');
    if ((await this.authority.actor(ctx)).role !== 'org-admin') throw new ForbiddenException('Workspace administration changed');
    const result = await this.ops.attestSettled(ctx, doc, record, reason); await this.event(ctx, result); return this.safe(result);
  }
}
