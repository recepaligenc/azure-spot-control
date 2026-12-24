import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { CloudPowerInputV1, CloudPowerResultV1, CloudPowerPendingV1, CloudPowerResolveV1 } from '../../../../contracts/src/cloud-connections';
import { AwsControlSdk, AwsPowerWriteRejected } from '../../providers/aws/aws-control-sdk';
import { AwsLiveSdk } from '../../providers/aws/aws-live-sdk';
import { awsVmTarget } from '../../providers/cloud-vm-details';
import { OrgService, type OrgContext } from '../org.service';
import { MongoAuditRepo } from '../repos/audit.repo';
import { CloudConnectionsRepo, type CloudConnectionDoc } from './cloud-connections.repo';
import { CloudPowerRepo, type CloudPowerRecord, type CloudAutomationApproval } from './cloud-power.repo';
import { AwsIntentWriteRejected, AwsScheduleSdk, awsIntentPatch } from '../../providers/aws/aws-schedule-sdk';
import { awsIntentAfter } from '../../providers/aws/aws-schedule-intent';
import { CloudScheduleAuthorityService } from './cloud-schedule-authority.service';
import { AwsDispatchNotSent, isAdapterUnavailable } from '../../providers/aws/aws-adapter-client';

@Injectable()
export class CloudPowerService {
  private readonly logger = new Logger(CloudPowerService.name);
  private readonly busy = new Set<string>();
  constructor(private readonly connections: CloudConnectionsRepo, private readonly ops: CloudPowerRepo,
    private readonly control: AwsControlSdk, private readonly reads: AwsLiveSdk,
    private readonly orgs: OrgService, private readonly audit: MongoAuditRepo,
    private readonly schedule: AwsScheduleSdk, private readonly authority: CloudScheduleAuthorityService) {}
  private safe(r: CloudPowerRecord): CloudPowerResultV1 {
    if (r.action !== 'start' && r.action !== 'stop') throw new NotFoundException('Power request not found');
    return { requestId: r.requestId, connectionId: r.connectionId, resourceId: r.resourceId, action: r.action,
      status: r.status, code: r.code, observedState: r.observedState, at: r.at, powerVersion: r.powerVersion, source: r.automaticApprovalId ? 'schedule' : 'manual' };
  }
  private async connection(ctx: OrgContext, id: string, journalOnly = false): Promise<CloudConnectionDoc> {
    if (!/^cc[a-f0-9]{24}$/.test(id)) throw new NotFoundException('Connection not found');
    const doc = await this.connections.get(ctx, id);
    if (!doc || doc.orgId !== ctx.orgId) throw new NotFoundException('Connection not found');
    if (doc.provider !== 'aws' || (!journalOnly && doc.status !== 'connected')) throw new ConflictException('An active AWS connection is required');
    return doc;
  }
  private async actor(ctx: OrgContext): Promise<void> {
    const current = await this.orgs.resolveContext(ctx.userId, ctx.orgId);
    if (current.orgId !== ctx.orgId || !['org-admin', 'operator'].includes(current.role)) throw new ForbiddenException('A current operator or workspace admin must request power actions');
  }
  private async event(ctx: OrgContext, record: CloudPowerRecord): Promise<void> {
    try { await this.audit.append(ctx, { actorUserId: record.actorUserId, action: 'cloud.power.' + record.status,
      detail: `${record.connectionId} ${record.requestId} ${record.action} source=${record.automaticApprovalId ? 'schedule' : 'manual'}`, providerEventId: `cloud-power:${record.requestId}:${record.status}` }); }
    catch { this.logger.warn('Cloud power audit projection unavailable; durable operation journal retained'); }
  }
  async execute(ctx: OrgContext, id: string, input: CloudPowerInputV1): Promise<CloudPowerResultV1> {
    return this.run(ctx, id, input);
  }
  async executeScheduled(ctx: OrgContext, id: string, input: CloudPowerInputV1, approval: CloudAutomationApproval, isCurrent?: () => boolean): Promise<CloudPowerResultV1> {
    return this.run(ctx, id, input, approval, isCurrent);
  }
  private async run(ctx: OrgContext, id: string, input: CloudPowerInputV1, automatic?: CloudAutomationApproval, isCurrent?: () => boolean): Promise<CloudPowerResultV1> {
    const key = `${ctx.orgId}:${id}`;
    if (this.busy.has(key) || this.busy.size >= 50 || [...this.busy].filter(k => k.startsWith(`${ctx.orgId}:`)).length >= 5) throw new ConflictException('A power check is already running; observe the existing request');
    this.busy.add(key);
    try { return await this.dispatch(ctx, id, input, automatic, isCurrent); } finally { this.busy.delete(key); }
  }
  private async dispatch(ctx: OrgContext, id: string, input: CloudPowerInputV1, automatic?: CloudAutomationApproval, isCurrent?: () => boolean): Promise<CloudPowerResultV1> {
    if (!this.control.enabled()) throw new ServiceUnavailableException({ code: 'control-disabled', message: 'AWS power control is disabled in this deployment.' });
    if (automatic && !this.schedule.enabled()) throw new ServiceUnavailableException('AWS scheduling is disabled');
    if (isCurrent && !isCurrent()) throw new ConflictException('Scheduled observation expired');
    await this.actor(ctx);
    if (!input || !['start', 'stop'].includes(input.action) || !/^[a-f0-9]{32}$/.test(input.requestId) ||
        !Number.isSafeInteger(input.expectedGeneration) || input.expectedGeneration < 1 || !Number.isSafeInteger(input.expectedPowerVersion) || input.expectedPowerVersion < 0 ||
        typeof input.acknowledgeComputeCharges !== 'boolean') throw new BadRequestException('Invalid power request');
    if (input.action === 'start' && !input.acknowledgeComputeCharges) throw new BadRequestException('Acknowledge ongoing AWS compute charges before starting');
    const doc = await this.connection(ctx, id); awsVmTarget(doc, input.resourceId);
    if (doc.generation !== input.expectedGeneration || doc.aws?.control?.status !== 'verified') throw new ConflictException('Reload the verified control connection before acting');
    // The path is pinned here, once, for every phase and every later recovery of this record (plan §4).
    const claimed = await this.ops.claim(ctx, doc, input, { stampManual: !automatic && this.schedule.enabled(), automatic, adapterPath: this.control.path() });
    if (!claimed.fresh) return this.safe(claimed.record); // Replays never call the provider.
    let record = claimed.record, intentAccepted = false;
    const path = record.adapterPath ?? 'node', route = { path, orgId: ctx.orgId, recordId: record.requestId };
    let finished: CloudPowerRecord;
    try {
      if (record.manualIntentRequired) {
        const tz = await this.authority.fallbackTz(ctx), observed = await this.schedule.observe(doc, input.resourceId, tz, path);
        if (observed.intent.status !== 'ready') throw new ConflictException('AWS manual intent is unreadable');
        const value = { kind: 'override' as const, override: input.action === 'start' ? 'run' as const : 'stop' as const, requestId: input.requestId };
        const patch = awsIntentPatch(value), after = awsIntentAfter(observed.intent, patch);
        record = await this.ops.prepareManualIntent(ctx, record, { patch, expectedRevision: observed.intent.revision, afterRevision: after.revision, observed: false });
        await this.schedule.executeIntent(doc, input.resourceId, observed.intent.revision, value, tz, async () => {
          await this.actor(ctx); if (!this.control.enabled() || !this.schedule.enabled()) throw new ForbiddenException('AWS control was disabled before manual intent');
          await this.ops.fence(ctx, doc, record, 'intent');
        }, route);
        intentAccepted = true;
      }
      const result = await this.control.executePower(doc, input.resourceId, input.action, async () => {
        await this.actor(ctx);
        if (!this.control.enabled() || ((record.intent || automatic) && !this.schedule.enabled())) throw new ForbiddenException('AWS control was disabled before dispatch');
        if (isCurrent && !isCurrent()) throw new ConflictException('Scheduled observation expired');
        await this.ops.fence(ctx, doc, record);
      }, automatic ? { revision: automatic.revision, fallbackTz: await this.authority.fallbackTz(ctx) } : undefined, route);
      finished = await this.ops.finish(ctx, record, result.status, null, result.state);
    } catch (error) {
      // If the fence commit itself was uncertain, only the durable record determines whether a write may exist.
      const current = await this.ops.get(ctx, id, input.requestId);
      if (!current) throw new ServiceUnavailableException('Power result unavailable; retain this request ID');
      const rejected = error instanceof AwsPowerWriteRejected || error instanceof AwsIntentWriteRejected;
      // Plan §3.3: an explicit adapter `not-sent` after the fence proves nothing was written in that phase.
      const notSent = error instanceof AwsDispatchNotSent;
      const knownIntentOnly = intentAccepted && current.dispatchPhase === 'intent';
      const uncertain = !!current.fencedAt && !rejected && !notSent && !knownIntentOnly;
      finished = await this.ops.finish(ctx, current, uncertain ? 'outcome-unknown' : 'failed',
        uncertain ? (current.dispatchPhase === 'intent' ? 'intent-outcome-unknown' : 'power-outcome-unknown')
          : rejected ? (error instanceof AwsIntentWriteRejected ? 'intent-provider-rejected' : 'provider-rejected')
          : notSent ? (intentAccepted ? 'power-refused-after-intent' : current.dispatchPhase === 'intent' ? 'intent-not-sent' : 'dispatch-not-sent')
          : knownIntentOnly ? 'power-refused-after-intent' : isAdapterUnavailable(error) ? 'aws-adapter-unavailable' : 'preflight-refused', null);
      // Diagnosability: the adapter's not-sent reason (a checked [a-z-] word) is the only record of WHY nothing was sent.
      if (notSent) this.logger.warn(`aws dispatch not-sent request=${input.requestId} phase=${current.dispatchPhase ?? 'power'} reason=${error.reason}`);
    }
    await this.event(ctx, finished); return this.safe(finished);
  }
  async observe(ctx: OrgContext, id: string, requestId: string): Promise<CloudPowerResultV1> {
    if (!/^[a-f0-9]{32}$/.test(requestId)) throw new NotFoundException('Power request not found');
    const doc = await this.connection(ctx, id, true), record = await this.ops.get(ctx, id, requestId);
    if (!record) throw new NotFoundException('Power request not found');
    this.safe(record);
    let current = record;
    if (record.status === 'preparing' && Date.now() - Date.parse(record.at) > 120_000) current = await this.ops.cancelUnsent(ctx, record);
    if (doc.status === 'connected' && ['accepted', 'dispatching', 'outcome-unknown'].includes(current.status)) {
      let revision: string | undefined, approval: CloudAutomationApproval | undefined;
      if (current.intent) {
        if (!this.schedule.enabled() || doc.generation !== current.generation || doc.aws?.schedule?.status !== 'verified') return this.safe(current);
        const intent = await this.schedule.observe(doc, record.resourceId, await this.authority.fallbackTz(ctx), current.adapterPath ?? 'node');
        if (intent.intent.status === 'ready') { revision = intent.intent.revision; approval = await this.authority.observed(ctx, doc, current, intent.intent); }
      }
      const details = await this.reads.vm(doc, record.resourceId, current.adapterPath ?? 'node');
      if (!await this.connections.active(ctx, id, doc.generation)) throw new ConflictException('Connection changed during power observation');
      current = await this.ops.observe(ctx, current, details.state, revision, approval);
    }
    await this.event(ctx, current); return this.safe(current);
  }
  async pending(ctx: OrgContext, id: string, resourceId: string): Promise<CloudPowerPendingV1> {
    const doc = await this.connection(ctx, id); awsVmTarget(doc, resourceId);
    const state = await this.ops.pending(ctx, id, resourceId);
    if (!await this.connections.active(ctx, id, doc.generation)) throw new ConflictException('Connection changed while reading pending actions');
    const intent = state.pending && (state.pending.action === 'schedule' || state.pending.action === 'override') ? state.pending : null;
    return { version: state.version, pending: state.pending && !intent ? this.safe(state.pending) : null,
      ...(intent ? { intentBlocker: { requestId: intent.requestId, action: intent.action as 'schedule' | 'override', status: intent.status } } : {}) };
  }
  async list(ctx: OrgContext, id: string): Promise<CloudPowerResultV1[]> {
    await this.connection(ctx, id, true);
    return (await this.ops.list(ctx, id)).map(record => this.safe(record));
  }
  async resolve(ctx: OrgContext, id: string, requestId: string, input: CloudPowerResolveV1): Promise<CloudPowerResultV1> {
    const current = await this.orgs.resolveContext(ctx.userId, ctx.orgId);
    if (current.orgId !== ctx.orgId || current.role !== 'org-admin') throw new ForbiddenException('A current workspace admin must attest a settled AWS request');
    const doc = await this.connection(ctx, id, true);
    const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
    if (!/^[a-f0-9]{32}$/.test(requestId) || input.providerSettled !== true || reason.length < 20 || reason.length > 500 || [...reason].some(char => { const code = char.charCodeAt(0); return code === 127 || (code < 32 && code !== 9 && code !== 10 && code !== 13); })) throw new BadRequestException('Confirm the prior AWS request is settled and provide a 20–500 character explanation');
    if (input.expectedGeneration !== doc.generation) throw new ConflictException('Connection changed; reload before resolving');
    const record = await this.ops.get(ctx, id, requestId);
    if (!record) throw new NotFoundException('Power request not found');
    this.safe(record);
    const still = await this.orgs.resolveContext(ctx.userId, ctx.orgId);
    if (still.orgId !== ctx.orgId || still.role !== 'org-admin') throw new ForbiddenException('Workspace administration changed before resolution');
    const resolved = await this.ops.attestSettled(ctx, doc, record, reason);
    await this.event(ctx, resolved); return this.safe(resolved);
  }
}
